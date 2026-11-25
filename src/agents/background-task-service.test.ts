import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hvAgents } from "../db/agent-schema.js";
import { hvUsers } from "../db/auth-schema.js";
import { openDatabase } from "../db/database.js";
import { migrateApplication } from "../db/migrations.js";
import { applicationDatabase, SharedDatabase, type ApplicationDatabase } from "../db/shared-database.js";
import { hvSubagents, hvSubagentRuns, type SubagentRow, type SubagentRun } from "../db/subagent-schema.js";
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
    migrateApplication(connection);
    database = new SharedDatabase(connection); db = applicationDatabase(database);
    execution = new ExecutionContextService(database);
    await db.insert(hvUsers).values({ id: "owner", name: "Owner", email: "owner@example.test" }).run();
    await db.insert(hvAgents).values({ id: "agent", userId: "owner", name: "Desk", creationRequestId: "creation", state: "ready", enabled: true, createdAt: Date.now(), updatedAt: Date.now() }).run();
    worker = (await db.insert(hvSubagents).values({ id: "worker", agentId: "agent", kind: "worker", name: "Analyst", instructions: "Evaluate only. Preserve evidence.", provider: "faux", modelId: "faux-1", enabled: false, persistent: true, conversationId: 123, tools: ["start_background_task", "stop_background_task", "delegate_subagent", "list_subagents", "publish_research", "get_subagent_run"], createdAt: Date.now(), updatedAt: Date.now() }).returning().all())[0]!;
    parent = (await db.insert(hvSubagentRuns).values({ id: "parent", agentId: "agent", subagentId: worker.id, requestId: "manual", source: "manual", task: "Evaluate BTC and ETH. Do not trade. Total hypothetical budget is 100 USD, not per instrument.", config: worker, phase: "executing", status: "running", conversationId: 123, deadlineAt: Date.now() + 60000, createdAt: Date.now() }).returning().all())[0]!;
    await database.transaction((tx) => execution.snapshotRunTx(tx, parent));
    actor = { agentId: "agent", userId: null, subagentId: worker.id, runId: parent.id, conversationId: 123, toolTaskId: 10 };
    let tail: Promise<unknown> = Promise.resolve();
    host = {
      execute: <T>(_agentId: string, action: () => Promise<T>) => { const result = tail.then(action); tail = result.catch(() => {}); return result; },
      internalRun: async (agentId, id) => { const run = await db.select().from(hvSubagentRuns).where(and(eq(hvSubagentRuns.agentId, agentId), eq(hvSubagentRuns.id, id))).get(); if (!run) throw new Error("Run missing"); return run; },
      dispatch: vi.fn(async () => {}),
      dispatchDeferred: vi.fn(),
      stop: vi.fn(async (_agentId, id) => { await db.update(hvSubagentRuns).set({ status: "cancelled", phase: "settled", finishedAt: Date.now() }).where(eq(hvSubagentRuns.id, id)).run(); }),
      changed: vi.fn(),
    };
    service = new BackgroundTaskService(db, database, execution, host);
  });
  afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });
  const start = () => service.start("agent", args, { actor });
  async function patchParent(patch: Partial<SubagentRun>) { await db.update(hvSubagentRuns).set(patch).where(eq(hvSubagentRuns.id, parent.id)).run(); }

  it("inherits frozen context and permissions, with a fresh conversation and fixed deadline, even for a paused manual worker", async () => {
    const context = await execution.runContext("agent", parent);
    await db.update(hvSubagents).set({ tools: [], instructions: "Changed after admission", persistent: false }).where(eq(hvSubagents.id, worker.id)).run();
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
    expect(await db.select().from(hvSubagentRuns).all()).toHaveLength(2);
    await expect(service.start("agent", { ...args, task: "Changed" }, { actor })).rejects.toThrow("reused");
    await db.update(hvSubagentRuns).set({ status: "completed", phase: "settled" }).where(eq(hvSubagentRuns.id, first.id)).run();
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
    expect(await db.select().from(hvSubagentRuns).all()).toHaveLength(2);
    await expect(service.start("agent", { ...args, task: "Changed" }, { actor })).rejects.toThrow("reused");
    expect(host.dispatchDeferred).toHaveBeenCalledTimes(1);
  });

  it("does not admit or dispatch a child when the tool call is already aborted", async () => {
    const reason = new Error("Tool call aborted");
    await expect(service.start("agent", args, { actor }, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(await db.select().from(hvSubagentRuns).all()).toHaveLength(1);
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
    await db.update(hvSubagentRuns).set({ config: worker, conversationId: 456, phase: "executing", status: "running" }).where(eq(hvSubagentRuns.id, child.id)).run();
    await expect(service.start("agent", args, { actor: { ...actor, runId: child.id, conversationId: 456, toolTaskId: 11 } })).rejects.toThrow("cannot start");
  });

  it.each(["waiting", "queued", "settled"] as const)("rejects new admission in parent phase %s", async (phase) => {
    await patchParent({ phase });
    await expect(start()).rejects.toMatchObject({ status: 409 });
  });

  it("rejects disabled Agents, expired assignments, and inactive parents", async () => {
    await db.update(hvAgents).set({ enabled: false }).where(eq(hvAgents.id, "agent")).run();
    await expect(start()).rejects.toThrow("disabled");
    await db.update(hvAgents).set({ enabled: true }).where(eq(hvAgents.id, "agent")).run();
    await patchParent({ deadlineAt: Date.now() - 1 });
    await expect(start()).rejects.toThrow("deadline");
    await patchParent({ deadlineAt: Date.now() + 60000, status: "cancelled" });
    await expect(start()).rejects.toThrow("no longer active");
  });

  it("counts completed children toward the total fan-out limit", async () => {
    for (let index = 0; index < 32; index++) {
      const child = await service.start("agent", { ...args, label: `Task ${index}` }, { actor: { ...actor, toolTaskId: 100 + index } });
      await db.update(hvSubagentRuns).set({ status: "completed", phase: "settled" }).where(eq(hvSubagentRuns.id, child.id)).run();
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
    const child = await start();
    await db.insert(hvSubagentRuns).values({ id: "other-parent", agentId: "agent", subagentId: worker.id, requestId: "other", source: "manual", task: "Other assignment", config: worker, phase: "settled", status: "completed", createdAt: Date.now() }).run();
    await db.update(hvSubagentRuns).set({ parentRunId: "other-parent" }).where(eq(hvSubagentRuns.id, child.id)).run();
    await expect(service.stopChild("agent", child.id, actor)).rejects.toThrow("own background tasks");
    expect(host.stop).not.toHaveBeenCalled();
  });

  it("keeps a legacy fallback outside the transaction and does not extend the parent's clock", async () => {
    await database.run("DELETE FROM hv_subagent_run_contexts WHERE run_id=?", parent.id);
    await patchParent({ deadlineAt: null });
    const child = await start();
    expect(child.deadlineAt).toBe(parent.createdAt + parent.config.timeoutSeconds * 1000);
    expect((await execution.runContext("agent", child)).insightStatus).toBe("legacy/none");
  });

  it("rolls back a child admission when its context cannot be persisted", async () => {
    await database.exec("CREATE TRIGGER reject_child_context BEFORE INSERT ON hv_subagent_run_contexts WHEN NEW.run_id != 'parent' BEGIN SELECT RAISE(ABORT, 'context unavailable'); END");
    await expect(start()).rejects.toThrow("context unavailable");
    expect(await db.select().from(hvSubagentRuns).all()).toHaveLength(1);
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(host.dispatchDeferred).not.toHaveBeenCalled();
  });

  it("rejects unknown arguments and empty assignment text", async () => {
    await expect(service.start("agent", { ...args, task: " " }, { actor })).rejects.toThrow("task");
    await expect(service.start("agent", { ...args, parentRunId: "forged" } as typeof args, { actor })).rejects.toThrow("arguments");
  });
});
