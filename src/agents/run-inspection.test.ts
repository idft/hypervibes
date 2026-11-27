import type { Harness } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import { putSubagentDefinition, putSubagentRun, SubagentDefinitionDoc, SubagentRunDoc } from "./subagent-documents.js";
import { subagentInput } from "./subagent-input.js";
import { workerTriggers } from "./worker-triggers.js";
import { memoryDocuments } from "../memory/documents.js";
import { copyDocumentValue } from "../db/document-value.js";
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
    database = new SharedDatabase(openDatabase(join(directory, "app.sqlite"))); vi.clearAllMocks();
    await database.documents(async (tx) => {
      for (const agentId of ["a", "b"]) await putSubagentDefinition(tx, { ...subagentInput({ name: agentId, instructions: "Observe", provider: "faux", modelId: "faux", tools: [], description: "", thinkingLevel: "", schedule: "", enabled: true, delegatable: true, persistent: false, delaySeconds: 0, completion: "save", timeoutSeconds: 900 }), id: `worker-${agentId}`, triggers: workerTriggers(undefined), agentId, kind: "worker", archived: false, templateOrigin: null, conversationId: null, nextRunAt: null, createdAt: 1, updatedAt: 1 });
    });
    await run("parent-1"); await run("child-1", "parent-1");
    await run("parent-2"); await run("child-2", "parent-2");
    await run("parent-3"); await run("child-3", "parent-3");
    await run("foreign-parent", null, "b"); await run("foreign-child", "foreign-parent", "b");
    await database.documents(async (tx) => {
      (await tx.doc(memoryDocuments, "a", null)).publications.push({ number: 1, status: "active", kind: "decision", topic: "test", instrument: null, interval: null, summary: "Child publication", content: "Content", payload: "{}", created_at: 1, evidence_as_of: null, valid_until: null, producer_subagent_id: "worker-a", source_run_id: "child-1", conversation_id: null, tool_task_id: null, links: [], artifactIds: [], retracted_at: null, retraction_reason: null });
    });
  });
  afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });
  async function run(id: string, parentRunId: string | null = null, agentId = "a") {
    await database.documents(async (tx) => {
      const subagentId = `worker-${agentId}`;
      const config = (await tx.doc(SubagentDefinitionDoc, subagentId, null)).value!;
      await putSubagentRun(tx, { id, agentId, subagentId, requestId: id, parentRunId, childLabel: parentRunId ? `Label ${id}` : null, instrument: parentRunId ? "BTC" : null, startHash: parentRunId ? "private-replay-hash" : null, source: "manual", task: `Task ${id}`, config, status: "completed", phase: "settled", deadlineAt: 9000, deliveredAt: parentRunId ? 2000 : null, result: `Result ${id}`, createdAt: 1000, finishedAt: 1500, reportedAt: null, conversationId: null, taskId: null });
    });
  }
  async function saved(id: string) { return database.documents(async (tx) => copyDocumentValue((await tx.doc(SubagentRunDoc, id, null)).value!)); }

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
    await database.documents(async (tx) => {
      for (const id of ["parent-1", "parent-2"]) (await tx.doc(SubagentRunDoc, id, null)).value!.conversationId = 7;
    });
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
