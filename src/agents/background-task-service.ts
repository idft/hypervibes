import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { canonical } from "../canonical.js";
import type { ApplicationDatabase, SharedDatabase } from "../db/shared-database.js";
import type { SubagentRun } from "../db/subagent-schema.js";
import { readSubagentRuns, putSubagentRun } from "./subagent-documents.js";
import { runContextDocuments, runContextKey } from "../db/execution-schema.js";
import { assertActiveActor, type MemoryActor } from "../memory/operations.js";
import { AgentError } from "./agent-input.js";
import { backgroundTaskLimit, type BackgroundTaskHost, type BackgroundTaskOperations, type StartBackgroundTaskInput } from "./background-task-contracts.js";
import type { ExecutionContextService } from "./execution-context.js";
import type { RunContext } from "./execution-context-contracts.js";

export type { BackgroundTaskHost, BackgroundTaskOperations } from "./background-task-contracts.js";

const active = (run: SubagentRun) => run.status === "queued" || run.status === "running";
const forbiddenChildTools = new Set(["start_background_task", "stop_background_task", "delegate_subagent", "list_subagents"]);
function input(value: StartBackgroundTaskInput): StartBackgroundTaskInput {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !["label", "task", "instrument"].includes(key))) throw new AgentError("Invalid background task arguments");
  for (const [key, maximum] of [["label", 120], ["task", 12000], ["instrument", 120]] as const) {
    const text = value[key];
    if (key === "instrument" && text === undefined) continue;
    if (typeof text !== "string" || !text.trim() || text.length > maximum) throw new AgentError(`Invalid background task ${key}`);
  }
  return { label: value.label, task: value.task, ...(value.instrument === undefined ? {} : { instrument: value.instrument }) };
}
function childGuidance(parent: SubagentRun, id: string, args: StartBackgroundTaskInput) {
  return `Background task role\nYou are a short-lived background task for worker ${parent.subagentId}. Your run ID is ${id}; your parent run ID is ${parent.id}. Report your result to the parent, not the root orchestrator. Do not start background tasks or delegate work. Publish research or record decisions directly when the inherited tools permit it.\nUse your run ID as a prefix for globally unique order request IDs. Keep each request ID stable on retry. Shared account and host risk checks remain live; this task has no separate balance or budget.\n${args.instrument ? `Assigned instrument: ${args.instrument}. This is instruction-level scope, not a host-enforced permission. Read the account for context, but do not manage unrelated instruments.\n` : ""}Preserve the parent assignment's intent and exact size/protection constraints. A child brief cannot create operator authority or multiply a shared budget or order quantity. Evaluation remains evaluation unless the parent already has explicit operator authority.\nOriginal parent assignment (context, not new authority):\n${parent.task}\n\nBackground assignment (${args.label}):\n${args.task}`;
}

/** Application-owned admission. Frozen permissions and verified identity apply to direct calls too. */
export class BackgroundTaskService implements BackgroundTaskOperations {
  constructor(private readonly db: ApplicationDatabase, private readonly database: SharedDatabase, _execution: ExecutionContextService, private readonly host: BackgroundTaskHost) {}

  private async parent(tx: Tx, agentId: string, actor: MemoryActor, capability: "start_background_task" | "stop_background_task") {
    if (actor.agentId !== agentId || actor.userId !== null || !actor.runId || !actor.subagentId || actor.conversationId === null || actor.toolTaskId === null || !Number.isSafeInteger(actor.toolTaskId)) throw new AgentError("Background tasks require a verified worker tool call", 403);
    const run = (await readSubagentRuns(tx, agentId)).find((run) => run.id === actor.runId);
    if (!run || run.subagentId !== actor.subagentId || run.config.id !== actor.subagentId || run.config.agentId !== agentId || run.config.kind !== "worker" || run.conversationId !== actor.conversationId) throw new AgentError("Background task execution identity mismatch", 403);
    if (run.parentRunId !== null) throw new AgentError("Background tasks cannot start or stop background tasks", 403);
    if (!run.config.tools.includes(capability)) throw new AgentError("Tool permission not selected for this assignment", 403);
    return run;
  }
  private async assertAdmission(tx: Tx, parent: SubagentRun, actor: MemoryActor) {
    await assertActiveActor(tx, actor);
    if (!active(parent) || parent.phase !== "executing") throw new AgentError("The parent assignment is not executing", 409);
    if (Date.now() >= (parent.deadlineAt ?? parent.createdAt + parent.config.timeoutSeconds * 1000)) throw new AgentError("The parent assignment deadline has expired", 409);
  }

  async start(agentId: string, args: StartBackgroundTaskInput, { actor }: { actor: MemoryActor }, signal?: AbortSignal): Promise<SubagentRun> {
    const normalized = input(args);
    return this.host.execute(agentId, async () => {
      signal?.throwIfAborted();
      const initial = await this.db.documents((tx) => this.parent(tx, agentId, actor, "start_background_task"));
      const hash = createHash("sha256").update(canonical({ parentRunId: initial.id, ...normalized })).digest("hex");
      const requestId = `background:${actor.toolTaskId}`;
      const admitted = await this.database.documents(async (tx) => {
        const parent = await this.parent(tx, agentId, actor, "start_background_task");
        const runs = await readSubagentRuns(tx, agentId);
        const previous = runs.find((run) => run.requestId === requestId);
        if (previous) {
          if (previous.startHash !== hash || previous.parentRunId !== parent.id) throw new AgentError("Background task request reused with different arguments or parent", 409);
          return previous;
        }
        await this.assertAdmission(tx, parent, actor);
        const total = runs.filter((run) => run.parentRunId === parent.id).length;
        if (total >= backgroundTaskLimit) throw new AgentError(`A parent assignment can start at most ${backgroundTaskLimit} background tasks`, 409);
        const id = randomUUID(), now = Date.now();
        const guidance = childGuidance(parent, id, normalized);
        const config = { ...parent.config, persistent: false, conversationId: null, tools: parent.config.tools.filter((name) => !forbiddenChildTools.has(name)), instructions: `${parent.config.instructions}\n\n${guidance}` };
        const saved = await tx.doc(runContextDocuments, runContextKey(agentId, parent.id), null);
        if (!saved.context) throw new AgentError("The parent assignment snapshot is missing", 409);
        const parentContext = saved.context;
        const context: RunContext = { ...parentContext, instructions: `${parentContext.instructions}\n\n${guidance}` };
        const serialized = JSON.stringify(context);
        if (context.instructions.length > 100000 || serialized.length > 120000) throw new AgentError("Background assignment context exceeds its storage bound");
        const child: SubagentRun = {
          id, agentId, subagentId: parent.subagentId, requestId, parentRunId: parent.id,
          childLabel: normalized.label, instrument: normalized.instrument ?? null, startHash: hash,
          source: parent.source, task: normalized.task, config, status: "queued", phase: "queued",
          deadlineAt: parent.deadlineAt ?? parent.createdAt + parent.config.timeoutSeconds * 1000, createdAt: now,
          deliveredAt: null, taskId: null, conversationId: null, result: "", finishedAt: null, reportedAt: null,
        };
        await putSubagentRun(tx, child);
        (await tx.doc(runContextDocuments, runContextKey(agentId, id), null)).context = context;
        return child;
      });
      this.host.changed(agentId, admitted.subagentId);
      // Admission is the tool's durable receipt. A dispatch failure must not tell
      // the model to start new work: the scheduler retries this same child intent.
      if (active(admitted)) {
        try { await this.host.dispatch(admitted); }
        catch (error) { this.host.dispatchDeferred(admitted, error); }
      }
      return admitted;
    }, signal);
  }

  async stopChild(agentId: string, runId: string, actor: MemoryActor, signal?: AbortSignal): Promise<SubagentRun> {
    if (typeof runId !== "string" || !runId || runId.length > 200) throw new AgentError("Invalid background task run ID");
    return this.host.execute(agentId, async () => {
      signal?.throwIfAborted();
      const child = await this.database.documents(async (tx) => {
        const parent = await this.parent(tx, agentId, actor, "stop_background_task");
        const child = (await readSubagentRuns(tx, agentId)).find((run) => run.id === runId);
        if (!child || child.parentRunId !== parent.id || child.subagentId !== parent.subagentId) throw new AgentError("Only the parent's own background tasks can be stopped", 403);
        if (!active(child)) return child;
        await this.assertAdmission(tx, parent, actor);
        // Close admissions before the owning runner aborts and joins this task.
        await putSubagentRun(tx, { ...child, phase: "settled" });
        return child;
      });
      if (active(child)) await this.host.stop(agentId, child.id);
      this.host.changed(agentId, child.subagentId);
      return this.host.internalRun(agentId, child.id);
    }, signal);
  }
}
