import type { Harness } from "@earendil-works/pi-durable";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.js";
import { migrateApplication } from "../db/migrations.js";
import { applicationDatabase, SharedDatabase } from "../db/shared-database.js";
import { hvSubagentRuns, hvSubagents } from "../db/subagent-schema.js";
import type { ExecutionContextService } from "./execution-context.js";
import { inspectRun, listRuns, RunListInputSchema, RunListResultSchema, RunReadResultSchema } from "./run-inspection.js";

describe("background task run inspection", () => {
  let directory: string, database: SharedDatabase;
  const window = { start: 0, end: 10000 };
  const conversation = vi.fn();
  const runContext = vi.fn();
  const harness = { conversation } as unknown as Harness;
  const execution = { runContext } as unknown as ExecutionContextService;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-run-inspection-"));
    const connection = openDatabase(join(directory, "app.sqlite")); migrateApplication(connection);
    database = new SharedDatabase(connection); vi.clearAllMocks();
    await database.exec(`INSERT INTO hv_users(id,name,email) VALUES ('owner','Owner','owner@example.test');
      INSERT INTO hv_agents(id,user_id,name,creation_request_id,created_at,updated_at) VALUES ('a','owner','A','a',1,1),('b','owner','B','b',1,1);
      INSERT INTO hv_subagents(id,agent_id,kind,name,instructions,provider,model_id,tools,created_at,updated_at) VALUES
        ('worker-a','a','worker','A','Observe','faux','faux','[]',1,1),('worker-b','b','worker','B','Observe','faux','faux','[]',1,1);`);
    await run("parent-1"); await run("child-1", "parent-1");
    await run("parent-2"); await run("child-2", "parent-2");
    await run("parent-3"); await run("child-3", "parent-3");
    await run("foreign-parent", null, "b"); await run("foreign-child", "foreign-parent", "b");
    await database.exec("INSERT INTO hv_memories(agent_id,number,kind,topic,summary,content,payload,created_at,producer_subagent_id,source_run_id) VALUES ('a',1,'decision','test','Child publication','Content','{}',1,'worker-a','child-1')");
  });
  afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });
  async function run(id: string, parentRunId: string | null = null, agentId = "a") {
    const db = applicationDatabase(database), subagentId = `worker-${agentId}`;
    const config = (await db.select().from(hvSubagents).where(eq(hvSubagents.id, subagentId)).get())!;
    await db.insert(hvSubagentRuns).values({ id, agentId, subagentId, requestId: id, parentRunId, childLabel: parentRunId ? `Label ${id}` : null, instrument: parentRunId ? "BTC" : null, startHash: parentRunId ? "private-replay-hash" : null, source: "manual", task: `Task ${id}`, config, status: "completed", phase: "settled", deadlineAt: 9000, deliveredAt: parentRunId ? 2000 : null, result: `Result ${id}`, createdAt: 1000, finishedAt: 1500 });
  }
  async function saved(id: string) { return (await applicationDatabase(database).select().from(hvSubagentRuns).where(eq(hvSubagentRuns.id, id)).get())!; }

  it("defaults to top-level history and keeps pagination stable with interleaved children", async () => {
    const first = await listRuns(database, "a", { ...window, limit: 2 });
    expect(first.items.map((run) => run.id)).toEqual(["parent-3", "parent-2"]);
    expect(first.next).toEqual({ time: 1000, id: "parent-2" });
    const second = await listRuns(database, "a", { ...window, limit: 2, before: first.next });
    expect(second.items.map((run) => run.id)).toEqual(["parent-1"]); expect(second.next).toBeNull();
    expect(first.items[0]).toMatchObject({ parentRunId: null, childLabel: null, instrument: null, phase: "settled", deadlineAt: 9000, deliveredAt: null });
    expect(Check(RunListResultSchema, first)).toBe(true);
    expect(Check(RunListResultSchema, second)).toBe(true);
    expect(JSON.stringify(first)).not.toContain("private-replay-hash");
  });

  it("exposes background and all runs only when requested, with exact parent and Agent filters", async () => {
    const background = await listRuns(database, "a", { ...window, kind: "background" });
    expect(background.items.map((run) => run.id)).toEqual(["child-3", "child-2", "child-1"]);
    expect(background.items[2]).toMatchObject({ parentRunId: "parent-1", childLabel: "Label child-1", instrument: "BTC", publicationCount: 1, deliveredAt: 2000 });
    const parent = await listRuns(database, "a", { ...window, parent_run_id: "parent-1" });
    expect(parent.items.map((run) => run.id)).toEqual(["child-1"]);
    expect((await listRuns(database, "a", { ...window, kind: "all" })).items).toHaveLength(6);
    expect((await listRuns(database, "a", { ...window, kind: "all", parent_run_id: "parent-1" })).items).toHaveLength(1);
    expect((await listRuns(database, "a", { ...window, parent_run_id: "foreign-parent" })).items).toEqual([]);
    expect((await listRuns(database, "a", { ...window, kind: "background", subagent_id: "worker-b" })).items).toEqual([]);
    expect((await listRuns(database, "a", { ...window, kind: "background", status: "failed" })).items).toEqual([]);
    expect(Check(RunListResultSchema, background)).toBe(true);
    expect(Check(RunListInputSchema, { ...window, kind: "background", parent_run_id: "parent-1" })).toBe(true);
  });

  it("validates kind and parent filters without accepting coercion or contradictory filters", async () => {
    for (const kind of ["child", "", 1, null, {}, ["all"]]) await expect(listRuns(database, "a", { ...window, kind })).rejects.toThrow("run kind");
    for (const parent_run_id of ["", 1, {}, "x".repeat(129)]) await expect(listRuns(database, "a", { ...window, parent_run_id })).rejects.toThrow("parent run ID");
    await expect(listRuns(database, "a", { ...window, kind: "top_level", parent_run_id: "parent-1" })).rejects.toThrow("parent run filter");
  });

  it("exposes parent metadata on every child section and keeps parent and child results separate", async () => {
    const child = await saved("child-1"), parent = await saved("parent-1");
    for (const section of ["overview", "task", "result", "publications", "activity"]) {
      const result = await inspectRun(database, execution, harness, "a", child, { run_id: child.id, section });
      expect(result).toMatchObject({ id: "child-1", parentRunId: "parent-1", childLabel: "Label child-1", instrument: "BTC", phase: "settled", deadlineAt: 9000, deliveredAt: 2000 });
      expect(Check(RunReadResultSchema, result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private-replay-hash");
      expect(JSON.stringify(result)).not.toContain("Result parent-1");
    }
    const result = await inspectRun(database, execution, harness, "a", parent, { run_id: parent.id });
    expect(result).toMatchObject({ parentRunId: null, resultPreview: "Result parent-1", publicationCount: 0 });
    expect(conversation).not.toHaveBeenCalled(); expect(runContext).not.toHaveBeenCalled();
  });

  it("retains background result inputs inside the assignment activity boundary", async () => {
    await database.run("UPDATE hv_subagent_runs SET conversation_id=7 WHERE id IN ('parent-1','parent-2')");
    const current = await saved("parent-1");
    const entries = [{ id: 10, kind: "pi.user", model: [] }, { id: 20, kind: "pi.user", model: [], text: "Background task results" }, { id: 21, kind: "pi.assistant", model: [] }, { id: 30, kind: "pi.user", model: [], text: "NEXT assignment" }];
    const tx = {
      submissionByRequest: vi.fn(async (_conversationId: number, requestId: string) => ({ entry: requestId === "assignment:parent-1" ? 10 : 30 })),
      scanEntries: vi.fn(async (filter: { minEntryId: number; maxEntryId?: number }) => ({ items: entries.filter((entry) => entry.id >= filter.minEntryId && (filter.maxEntryId === undefined || entry.id <= filter.maxEntryId)), next: null })),
    };
    conversation.mockResolvedValue({ id: 7, commit: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
    const activity = await inspectRun(database, execution, harness, "a", current, { run_id: current.id, section: "activity" });
    expect(activity).toMatchObject({ items: [{ id: 10 }, { id: 20 }, { id: 21 }] });
    expect(tx.scanEntries).toHaveBeenCalledWith(expect.objectContaining({ minEntryId: 10, maxEntryId: 29 }), 10);
    expect(tx.submissionByRequest.mock.calls.map((call) => call[1])).toEqual(["assignment:parent-1", "assignment:parent-2"]);
  });
});
