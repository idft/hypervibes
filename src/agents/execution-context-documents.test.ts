import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import { deleteExecutionContexts } from "../db/execution-schema.js";
import type { SubagentRun } from "../db/subagent-schema.js";
import { insertDefaultSubagents } from "./default-subagents.js";
import { ExecutionContextService } from "./execution-context.js";
import { readSubagentDefinitions } from "./subagent-documents.js";

let directory: string, database: SharedDatabase;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "hv-execution-docs-"));
  database = new SharedDatabase(openDatabase(join(directory, "app.sqlite")));
});
afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });
const model = { provider: "faux", modelId: "faux-1", thinkingLevel: "" };
const aId = "11111111-1111-4111-8111-111111111111", bId = "22222222-2222-4222-8222-222222222222";
async function fixture(agentId: string): Promise<SubagentRun> {
  const [config] = await database.documents((tx) => insertDefaultSubagents(tx, agentId, randomUUID(), model));
  return { id: "same-run", agentId, subagentId: config!.id, config: config!, requestId: "request", parentRunId: null, childLabel: null, instrument: null, startHash: null, source: "manual", task: "Observe", status: "running", phase: "executing", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null, result: "", createdAt: 1, finishedAt: null, reportedAt: null };
}
it("isolates immutable run snapshots and cleans only the deleted Agent", async () => {
  const execution = new ExecutionContextService(database);
  vi.spyOn(execution.insights, "snapshotTx").mockImplementation(async (_tx, agentId, scope) => ({ scope, version: 1, content: `Guidance ${agentId}` }));
  const a = await fixture(aId), b = await fixture(bId);
  await database.documents((tx) => execution.snapshotRunTx(tx, a));
  await database.documents((tx) => execution.snapshotRunTx(tx, b));
  expect((await execution.runContext(aId, a)).instructions).toContain(`Guidance ${aId}`);
  expect((await execution.runContext(bId, b)).instructions).not.toContain(`Guidance ${aId}`);
  await expect(database.documents((tx) => execution.snapshotRunTx(tx, a))).rejects.toThrow("already frozen");
  await database.documents((tx) => deleteExecutionContexts(tx, aId, [a.id]));
  await expect(execution.runContext(aId, a)).rejects.toThrow("unavailable");
  expect((await execution.runContext(bId, b)).instructions).toContain(`Guidance ${bId}`);
});
it("rolls back default imports and snapshots with the caller transaction", async () => {
  const request = randomUUID();
  await expect(database.documents(async (tx) => {
    await insertDefaultSubagents(tx, aId, request, model);
    throw new Error("abort import");
  })).rejects.toThrow("abort import");
  expect(await database.documents((tx) => readSubagentDefinitions(tx, aId))).toEqual([]);
  const imported = await database.documents((tx) => insertDefaultSubagents(tx, aId, request, model));
  expect(imported).toHaveLength(3);
  expect(await database.documents((tx) => insertDefaultSubagents(tx, aId, request, model))).toEqual(imported);
  const execution = new ExecutionContextService(database), run = await fixture(aId);
  vi.spyOn(execution.insights, "snapshotTx").mockImplementation(async (_tx, _agentId, scope) => ({ scope, version: 0, content: "" }));
  await expect(database.documents(async (tx) => {
    await execution.snapshotRunTx(tx, run);
    throw new Error("abort admission");
  })).rejects.toThrow("abort admission");
  await expect(execution.runContext(aId, run)).rejects.toThrow("unavailable");
  expect((await execution.runContext(aId, { ...run, status: "skipped" })).insightStatus).toBe("not_admitted");
});
