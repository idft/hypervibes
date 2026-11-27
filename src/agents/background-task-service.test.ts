import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertAgent, updateAgent } from "../db/agent-schema.js";
import { seedUsers, seedRun, patchRun, patchDefinition } from "./document-test-fixtures.js";
import { putSubagentDefinition, readSubagentRuns } from "./subagent-documents.js";
import { runContextDocuments, runContextKey } from "../db/execution-schema.js";
import { openDatabase } from "../db/database.js";
import { applicationDatabase, SharedDatabase, type ApplicationDatabase } from "../db/shared-database.js";
import type { SubagentRow, SubagentRun } from "../db/subagent-schema.js";
import type { MemoryActor } from "../memory/operations.js";
import { BackgroundTaskService } from "./background-task-service.js";
import type { BackgroundTaskHost } from "./background-task-contracts.js";
import { ExecutionContextService } from "./execution-context.js";

const args = { label: "BTC analysis", task: "Evaluate BTC without trading; publish your findings.", instrument: "BTC" };
describe("background task trusted admission", () => {
  let directory: string, database: SharedDatabase, db: ApplicationDatabase, execution: ExecutionContextService;
  let service: BackgroundTaskService, host: BackgroundTaskHost, actor: MemoryActor, worker: SubagentRow, parent: SubagentRun;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-background-"));
    const connection = openDatabase(join(directory, "test.sqlite"));
    database = new SharedDatabase(connection); db = applicationDatabase(database);
    execution = new ExecutionContextService(database);
    await seedUsers(database);
    await database.documents((tx) => insertAgent(tx, { id: "agent", userId: "owner", name: "Desk", creationRequestId: "creation", state: "ready", enabled: true, conversationId: null, initialProvider: null, initialModelId: null, error: null, tradingAccountAddress: null, createdAt: Date.now(), updatedAt: Date.now() }));
    worker = { id: "worker", agentId: "agent", kind: "worker", name: "Analyst", instructions: "Evaluate only. Preserve evidence.", provider: "faux", modelId: "faux-1", enabled: false, persistent: true, conversationId: 123, tools: ["start_background_task", "stop_background_task", "delegate_subagent", "list_subagents", "publish_research", "get_subagent_run"], description: "", thinkingLevel: "", triggers: { inboxEnabled: false, workerDelegates: [], researchSources: [], fills: false, orderChanges: false }, templateOrigin: null, archived: false, delegatable: true, schedule: "", delaySeconds: 0, nextRunAt: null, completion: "save", timeoutSeconds: 900, createdAt: Date.now(), updatedAt: Date.now() };
    await database.documents((tx) => putSubagentDefinition(tx, worker));
    await seedRun(database, { id: "parent", agentId: "agent", subagentId: worker.id, requestId: "manual", source: "manual", task: "Evaluate BTC and ETH. Do not trade. Total hypothetical budget is 100 USD, not per instrument.", config: worker, phase: "executing", status: "running", conversationId: 123, deadlineAt: Date.now() + 60000, createdAt: Date.now() });
    parent = (await database.documents((tx) => readSubagentRuns(tx, "agent")))[0]!;
    actor = { agentId: "agent", userId: null, subagentId: worker.id, runId: parent.id, conversationId: 123, toolTaskId: 10 };
    let tail: Promise<unknown> = Promise.resolve();
    host = {
      execute: <T>(_agentId: string, action: () => Promise<T>) => { const result = tail.then(action); tail = result.catch(() => {}); return result; },
      internalRun: async (agentId, id) => { const run = await database.documents(async (tx) => (await readSubagentRuns(tx, agentId)).find((run) => run.id === id)); if (!run) throw new Error("Run missing"); return run; },
      dispatch: vi.fn(async () => {}),
      dispatchDeferred: vi.fn(),
      stop: vi.fn(async (_agentId, id) => { await patchRun(database, id, { status: "cancelled", phase: "settled", finishedAt: Date.now() }); }),
      changed: vi.fn(),
    };
    service = new BackgroundTaskService(db, database, execution, host);
  });
  afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });
  const start = () => service.start("agent", args, { actor });
  async function patchParent(patch: Partial<SubagentRun>) { await patchRun(database, parent.id, patch); }

  it("inherits frozen context and permissions, with a fresh conversation and fixed deadline, even for a paused manual worker", async () => {
    const context = await execution.runContext("agent", parent);
    await patchDefinition(database, worker.id, { tools: [], instructions: "Changed after admission", persistent: false });
    const child = await start();
    expect(child).toMatchObject({ parentRunId: parent.id, childLabel: args.label, instrument: "BTC", status: "queued", phase: "queued", conversationId: null, taskId: null, source: "manual", deadlineAt: parent.deadlineAt, reportedAt: null, deliveredAt: null });
    expect(child.createdAt).toBeGreaterThanOrEqual(parent.createdAt);
    expect(child.config).toMatchObject({ persistent: false, conversationId: null, tools: ["publish_research", "get_subagent_run"], provider: worker.provider, modelId: worker.modelId });
    expect(child.config.instructions).toContain(worker.instructions);
    expect(child.config.instructions).not.toContain("Changed after admission");
    const saved = await execution.runContext("agent", child);
    expect(saved.insights).toEqual(context.insights);
    expect(saved.instructions.startsWith(context.instructions)).toBe(true);
    expect(saved.instructions).toContain(parent.task);
    expect(saved.instructions).toContain(child.id);
    expect(saved.instructions).toContain("cannot create operator authority");
    expect(saved.instructions).toContain("Keep each request ID stable on retry");
    expect(host.dispatch).toHaveBeenCalledWith(child);
    expect(host.changed).toHaveBeenCalledWith("agent", worker.id);
  });

  it("deduplicates exact durable tool-task replay, including after completion, but rejects changed arguments", async () => {
    const [first, replay] = await Promise.all([start(), start()]);
    expect(replay.id).toBe(first.id);
    expect(await database.documents((tx) => readSubagentRuns(tx, "agent"))).toHaveLength(2);
    await expect(service.start("agent", { ...args, task: "Changed" }, { actor })).rejects.toThrow("reused");
    await patchRun(database, first.id, { status: "completed", phase: "settled" });
    await patchParent({ status: "completed", phase: "settled" });
    expect((await start()).id).toBe(first.id);
  });

  it("returns the committed receipt after dispatch fails and replays without another child", async () => {
    const failure = new Error("Dispatch unavailable after admission");
    vi.mocked(host.dispatch).mockRejectedValueOnce(failure);
    const admitted = await start();
    expect(admitted).toMatchObject({ parentRunId: parent.id, status: "queued", taskId: null });
    expect(await host.internalRun("agent", admitted.id)).toEqual(admitted);
    expect(host.dispatchDeferred).toHaveBeenCalledExactlyOnceWith(admitted, failure);
    expect(host.changed).toHaveBeenCalledWith("agent", worker.id);
    expect((await execution.runContext("agent", admitted)).instructions).toContain(admitted.id);

    expect(await start()).toEqual(admitted);
    expect(host.dispatch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(host.dispatch).mock.calls.map(([run]) => run.id)).toEqual([admitted.id, admitted.id]);
    expect(await database.documents((tx) => readSubagentRuns(tx, "agent"))).toHaveLength(2);
    await expect(service.start("agent", { ...args, task: "Changed" }, { actor })).rejects.toThrow("reused");
    expect(host.dispatchDeferred).toHaveBeenCalledTimes(1);
  });

  it("does not admit or dispatch a child when the tool call is already aborted", async () => {
    const reason = new Error("Tool call aborted");
    await expect(service.start("agent", args, { actor }, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(await database.documents((tx) => readSubagentRuns(tx, "agent"))).toHaveLength(1);
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(host.dispatchDeferred).not.toHaveBeenCalled();
  });

  it.each([
    ["root", { runId: null }],
    ["operator", { userId: "owner" }],
    ["other Agent", { agentId: "other" }],
    ["other worker", { subagentId: "other" }],
    ["other conversation", { conversationId: 456 }],
    ["no conversation", { conversationId: null }],
    ["no tool task", { toolTaskId: null }],
  ])("rejects an unverified %s identity", async (_label, patch) => {
    await expect(service.start("agent", args, { actor: { ...actor, ...patch } })).rejects.toMatchObject({ status: 403 });
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("rejects direct backend calls without frozen permission and never widens tools from the live definition", async () => {
    await patchParent({ config: { ...worker, tools: [] } });
    await expect(start()).rejects.toThrow("permission");
    await expect(service.stopChild("agent", "missing", actor)).rejects.toThrow("permission");
  });

  it("rejects nested spawning even if a forged child config includes the spawning tools", async () => {
    const child = await start();
    await patchRun(database, child.id, { config: worker, conversationId: 456, phase: "executing", status: "running" });
    await expect(service.start("agent", args, { actor: { ...actor, runId: child.id, conversationId: 456, toolTaskId: 11 } })).rejects.toThrow("cannot start");
  });

  it.each(["waiting", "queued", "settled"] as const)("rejects new admission in parent phase %s", async (phase) => {
    await patchParent({ phase });
    await expect(start()).rejects.toMatchObject({ status: 409 });
  });

  it("rejects disabled Agents, expired assignments, and inactive parents", async () => {
    await database.documents((tx) => updateAgent(tx, "agent", { enabled: false }));
    await expect(start()).rejects.toThrow("disabled");
    await database.documents((tx) => updateAgent(tx, "agent", { enabled: true }));
    await patchParent({ deadlineAt: Date.now() - 1 });
    await expect(start()).rejects.toThrow("deadline");
    await patchParent({ deadlineAt: Date.now() + 60000, status: "cancelled" });
    await expect(start()).rejects.toThrow("no longer active");
  });

  it("counts completed children toward the total fan-out limit", async () => {
    for (let index = 0; index < 32; index++) {
      const child = await service.start("agent", { ...args, label: `Task ${index}` }, { actor: { ...actor, toolTaskId: 100 + index } });
      await patchRun(database, child.id, { status: "completed", phase: "settled" });
    }
    await expect(start()).rejects.toThrow("at most 32");
    expect(host.dispatch).toHaveBeenCalledTimes(32);
  });

  it("stops only a direct child, does not stop its sibling, and permits a terminal replay", async () => {
    const child = await start();
    const sibling = await service.start("agent", { ...args, instrument: "ETH" }, { actor: { ...actor, toolTaskId: 11 } });
    expect((await service.stopChild("agent", child.id, actor)).status).toBe("cancelled");
    expect((await host.internalRun("agent", sibling.id)).status).toBe("queued");
    await patchParent({ phase: "settled", status: "completed" });
    expect((await service.stopChild("agent", child.id, actor)).status).toBe("cancelled");
    expect(host.stop).toHaveBeenCalledTimes(1);
    await expect(service.stopChild("agent", parent.id, actor)).rejects.toThrow("own background tasks");
    await expect(service.stopChild("other", sibling.id, actor)).rejects.toThrow("verified worker");
  });

  it("rejects stopping another parent's child in the same Agent and worker", async () => {
    await seedRun(database, { id: "other-parent", agentId: "agent", subagentId: worker.id, requestId: "other", source: "manual", task: "Other assignment", config: worker, phase: "settled", status: "completed", createdAt: Date.now() });
    await seedRun(database, { id: "other-child", agentId: "agent", subagentId: worker.id, requestId: "other-child", source: "manual", task: "Other child", config: worker, parentRunId: "other-parent", createdAt: Date.now() });
    const child = await host.internalRun("agent", "other-child");
    await expect(service.stopChild("agent", child.id, actor)).rejects.toThrow("own background tasks");
    expect(host.stop).not.toHaveBeenCalled();
  });

  it("does not extend the parent's clock when no explicit deadline was recorded", async () => {
    await patchParent({ deadlineAt: null });
    const child = await start();
    expect(child.deadlineAt).toBe(parent.createdAt + parent.config.timeoutSeconds * 1000);
    expect((await execution.runContext("agent", child)).insights).toEqual((await execution.runContext("agent", parent)).insights);
  });

  it("rejects missing admitted snapshots without creating a child", async () => {
    await database.documents((tx) => tx.retireDoc(runContextDocuments, runContextKey("agent", parent.id)));
    await expect(start()).rejects.toThrow("snapshot");
    expect(await database.documents((tx) => readSubagentRuns(tx, "agent"))).toHaveLength(1);
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("rolls back a child admission when its context cannot be persisted", async () => {
    const documents = database.documents.bind(database);
    vi.spyOn(database, "documents").mockImplementation((action) => documents((tx) => action(new Proxy(tx, {
      get(target, property, receiver) {
        if (property === "doc") return (...args: unknown[]) => {
          if (args[0] === runContextDocuments && args[1] !== runContextKey("agent", parent.id)) throw new Error("context unavailable");
          return Reflect.apply(target.doc, target, args);
        };
        return Reflect.get(target, property, receiver);
      },
    }))));
    await expect(start()).rejects.toThrow("context unavailable");
    expect(await database.documents((tx) => readSubagentRuns(tx, "agent"))).toHaveLength(1);
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(host.dispatchDeferred).not.toHaveBeenCalled();
  });

  it("rejects unknown arguments and empty assignment text", async () => {
    await expect(service.start("agent", { ...args, task: " " }, { actor })).rejects.toThrow("task");
    await expect(service.start("agent", { ...args, parentRunId: "forged" } as typeof args, { actor })).rejects.toThrow("arguments");
  });
});
