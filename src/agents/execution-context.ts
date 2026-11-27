import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, ToolTask, type ContextEdit, type ConversationId, type EntryId, type Harness, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { copyDocumentValue } from "../db/document-value.js";
import { runContextDocuments, runContextKey } from "../db/execution-schema.js";
import { readSubagentDefinitions, readSubagentRuns, SubagentDefinitionDoc, SubagentRunDoc } from "./subagent-documents.js";
import type { SharedDatabase } from "../db/shared-database.js";
import type { SubagentRow, SubagentRun } from "../db/subagent-schema.js";
import { InsightService } from "../memory/insight-service.js";
import { MemoryService } from "../memory/memory-service.js";
import { renderInsightSections } from "../memory/insight-contracts.js";
import type { MemoryActor, MemoryAuthorization } from "../memory/operations.js";
import { AgentError } from "./agent-input.js";
import type { RunContext } from "./execution-context-contracts.js";
import { workerInstructions } from "./subagent-input.js";
import { OrchestratorInsightsDoc, orchestratorInsightsSection } from "./orchestrator-insights.js";

/**
 * Resolves tool calls to trusted application identity and freezes per-run
 * insight snapshots. Inbox assignment intents distinguish operator requests
 * from automated evidence; risk settings remain the enforced trading policy
 * and tool selection is the permission system.
 */
export class ExecutionContextService {
  private readonly bindings = new Map<string, { harness: Harness; root: ConversationId }>();
  readonly insights: InsightService;
  readonly memories: MemoryService;
  constructor(private readonly db: SharedDatabase, private readonly reportInsightError?: (error: unknown) => void) {
    this.insights = new InsightService(db, this.authorize);
    this.memories = new MemoryService(db, this.authorize);
  }
  bind(agentId: string, harness: Harness, root: ConversationId) { this.bindings.set(agentId, { harness, root }); }
  unbind(agentId: string) { this.bindings.delete(agentId); }

  /** Snapshots current insights and renders the exact run instructions. */
  async snapshotRunTx(tx: Tx, run: SubagentRun) {
    const agent = await this.insights.snapshotTx(tx, run.agentId, { kind: "agent" });
    const worker = await this.insights.snapshotTx(tx, run.agentId, { kind: "worker", subagentId: run.subagentId });
    const instructions = `${workerInstructions(run.config)}\n\n${renderInsightSections(agent, worker)}`;
    if (instructions.length > 100000) throw new AgentError("Assignment instructions exceed the context limit; consolidate configuration");
    const context: RunContext = { version: 2, instructions, insights: { agent, worker }, insightStatus: "snapshot" };
    const serialized = JSON.stringify(context);
    if (serialized.length > 120000) throw new AgentError("Assignment context exceeds its storage bound; consolidate instructions/insights");
    const saved = await tx.doc(runContextDocuments, runContextKey(run.agentId, run.id), null);
    if (saved.context) throw new AgentError("Assignment context is already frozen", 409);
    saved.context = context;
    return context;
  }
  async runContext(agentId: string, run: SubagentRun): Promise<RunContext> {
    const saved = await this.db.documents(async (tx) => copyDocumentValue((await tx.doc(runContextDocuments, runContextKey(agentId, run.id), null)).context));
    if (saved) return saved;
    if (run.status === "skipped") return { version: 2, instructions: "No instructions were injected: this assignment was skipped before admission.", insights: null, insightStatus: "not_admitted" };
    throw new AgentError("Assignment context is unavailable", 503);
  }

  /** A root response gets Agent-wide guidance once, independent of its input
   * source and tools. Persist before request preparation can send it to a model. */
  async orchestratorInsights(agentId: string, conversationId: ConversationId, context: Context): Promise<string> {
    const binding = this.bindings.get(agentId);
    if (!binding || binding.root !== conversationId) throw new AgentError("Orchestrator insight binding unavailable", 503);
    const { harness, root } = binding;
    const input = (await harness.snapshot(LiveDoc, root, context))?.run?.inputs[0];
    if (input === undefined) throw new AgentError("Orchestrator insights require an active response", 503);
    const previous = await harness.snapshot(OrchestratorInsightsDoc, root, context);
    if (previous?.input === input) return previous.instructions;

    // Never nest application and agent Durable commits. An unavailable advisory
    // document is explicit and fixed for this response, not stale/empty guidance.
    let instructions: string;
    try { instructions = renderInsightSections(await this.insights.current(agentId, { kind: "agent" })); }
    catch (error) {
      this.reportInsightError?.(error);
      instructions = "Agent-wide insights are unavailable for this response. Do not infer that the document is empty or rely on an older insights block. Follow the user's assignment, configured instructions, tool permissions and enforced risk settings.";
    }
    const main = await harness.conversation(root, context);
    if (!main) throw new AgentError("Orchestrator conversation unavailable", 503);
    const view = previous?.instructions === instructions ? undefined : await main.context(context);
    // Positional system patches otherwise leave old guidance in active history.
    // Retire only our section, preserving static instructions/tools and the audit.
    const edits: ContextEdit[] = view?.entries.flatMap((entry, index) => {
      const messages = view.contributions[index] ?? [];
      if (!messages.some((message) => message.role === "system" && message.sections?.[orchestratorInsightsSection] !== undefined)) return [];
      return [{ target: entry.id, action: "replace" as const, messages: messages.map((message) => message.role === "system" && message.sections?.[orchestratorInsightsSection] !== undefined ? { ...message, sections: Object.fromEntries(Object.entries(message.sections).filter(([key]) => key !== orchestratorInsightsSection)) } : message) }];
    }) ?? [];
    return main.commit(async (tx) => {
      if ((await tx.doc(LiveDoc, root)).run?.inputs[0] !== input) throw new AgentError("Orchestrator response changed during insight capture", 409);
      const saved = await tx.doc(OrchestratorInsightsDoc, root);
      if (saved.input !== input) {
        if (edits.length) await tx.appendEntry(root, { kind: "hv.orchestrator-insights-retired", data: { input }, edits });
        saved.input = input;
        saved.instructions = instructions;
      }
      return saved.instructions;
    }, context);
  }

  /** Task-local identity survives replay; assignment entry boundaries prevent an
   * old call in a persistent conversation being attributed to a newer run. */
  async resolve(agentId: string, api: ToolExecutionApi, context: Context): Promise<{ actor: MemoryActor; config: SubagentRow }> {
    const memo = "hv.execution-identity.v2";
    const decode = (value: string) => {
      const resolved = JSON.parse(value) as { actor: MemoryActor; config: SubagentRow };
      if (resolved.actor.agentId !== agentId || resolved.actor.conversationId !== api.conversationId || resolved.actor.toolTaskId !== api.taskId) throw new AgentError("Tool identity mismatch", 403);
      return resolved;
    };
    const saved = await api.memo<string>(memo, context);
    if (saved !== undefined) return decode(saved);
    const binding = this.bindings.get(agentId);
    if (!binding) throw new AgentError("Execution binding unavailable", 503);
    let runId: string | null = null, config: SubagentRow;
    if (api.conversationId === binding.root) {
      const root = await this.db.documents(async (tx) => copyDocumentValue((await readSubagentDefinitions(tx, agentId)).find((row) => row.kind === "orchestrator")));
      if (!root) throw new AgentError("Root configuration unavailable", 503);
      config = await this.definition(agentId, root.id);
    } else {
      const assistant = await this.assistantEntry(api, context);
      const runs = await this.db.documents(async (tx) => copyDocumentValue((await readSubagentRuns(tx, agentId)).filter((run) => run.conversationId === api.conversationId)));
      let matched: { id: string; config: SubagentRow; entry: number } | undefined;
      const conversation = await binding.harness.conversation(api.conversationId, context);
      await conversation?.commit(async (tx) => {
        for (const run of runs) {
          const submission = await tx.submissionByRequest(api.conversationId, `assignment:${run.id}`);
          if (submission?.entry !== undefined && submission.entry <= assistant && (!matched || submission.entry > matched.entry)) matched = { ...run, entry: submission.entry };
        }
      }, context);
      if (!matched) throw new AgentError("Tool execution has no resolvable application identity", 403);
      config = matched.config;
      runId = matched.id;
    }
    const actor: MemoryActor = { agentId, userId: null, subagentId: config.id, runId, conversationId: api.conversationId, toolTaskId: api.taskId };
    return decode(await api.memo(memo, JSON.stringify({ actor, config }), context));
  }
  /** Direct and Code Mode nested calls both lead to one model tool entry. */
  private async assistantEntry(api: ToolExecutionApi, context: Context): Promise<EntryId> {
    let id = api.taskId;
    const seen = new Set<number>();
    for (let depth = 0; depth < 32 && !seen.has(id); depth++) {
      seen.add(id);
      const task = await api.getTask(id, context);
      if (!task || task.conversationId !== api.conversationId) break;
      if (task.kind === ToolTask.definition.name) {
        const input = task.input as { kind?: string; assistant?: EntryId };
        if (input.kind === "model" && input.assistant !== undefined) return input.assistant;
      }
      if (task.owner === undefined) break;
      id = task.owner;
    }
    throw new AgentError("Cannot resolve tool assignment ancestry", 403);
  }
  private async definition(agentId: string, id: string): Promise<SubagentRow> {
    const row = await this.db.documents(async (tx) => copyDocumentValue((await tx.doc(SubagentDefinitionDoc, id, null)).value));
    if (!row || row.agentId !== agentId) throw new AgentError("Subagent not found", 404);
    return row;
  }
  /** Operator actor for authenticated UI memory/insight edits. */
  operator(agentId: string, userId: string): MemoryActor {
    return { agentId, userId, subagentId: null, runId: null, conversationId: null, toolTaskId: null };
  }

  readonly authorize: MemoryAuthorization = async (tx, actor, capability, targetWorkerId) => {
    if (actor.userId && actor.subagentId === null && actor.runId === null && actor.toolTaskId === null) return;
    const tools = await this.actorTools(tx, actor);
    if (!tools.includes(capability)) throw new AgentError("Tool permission not selected for this assignment", 403);
    if (targetWorkerId) {
      const target = (await tx.doc(SubagentDefinitionDoc, targetWorkerId, null)).value;
      if (!target || target.agentId !== actor.agentId || target.kind !== "worker") throw new AgentError("Insight target is not a worker in this Agent", 403);
    }
  };
  /** Revalidates saved identity and returns the effective tool selection. */
  private async actorTools(tx: Tx, actor: MemoryActor): Promise<string[]> {
    if (!actor.subagentId) throw new AgentError("Unverified actor", 403);
    if (actor.runId) {
      const run = (await tx.doc(SubagentRunDoc, actor.runId, null)).value;
      if (!run || run.agentId !== actor.agentId || run.subagentId !== actor.subagentId || !["queued", "running"].includes(run.status) || (run.conversationId !== null && run.conversationId !== actor.conversationId)) throw new AgentError("Run is no longer active or does not match execution", 409);
      return run.config.tools;
    }
    const orchestrator = (await tx.doc(SubagentDefinitionDoc, actor.subagentId, null)).value;
    if (!orchestrator || orchestrator.agentId !== actor.agentId || orchestrator.kind !== "orchestrator" || orchestrator.archived) throw new AgentError("Invalid root producer", 403);
    return orchestrator.tools;
  }
}