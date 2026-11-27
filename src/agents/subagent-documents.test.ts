import { afterEach, expect, it } from "vitest";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import type { SubagentRow, SubagentRun, WorkerRequest } from "../db/subagent-schema.js";
import type { Tx } from "@earendil-works/pi-durable";
import { AgentRunLifecycleDoc, SubagentRunDoc, WorkerRequestDoc, deleteSubagentDocuments, getSubagentRunByRequest, getWorkerRequestByEvent, putSubagentDefinition, putSubagentRun, putWorkerRequest, readActiveSubagentRuns, readRecoverableSubagentRuns, readSubagentChildRuns, readSubagentDefinitions, readSubagentRuns, readWorkerPendingRequests, readWorkerSubscriptions } from "./subagent-documents.js";

let database: SharedDatabase | undefined;
afterEach(async () => { await database?.close(); });
function definition(id: string, agentId: string): SubagentRow {
  return { id, agentId, kind: "worker", name: id, description: "", instructions: "Inspect", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: [], triggers: { inboxEnabled: true, researchSources: [], workerDelegates: [], fills: true, orderChanges: false }, templateOrigin: null, enabled: true, archived: false, delegatable: true, persistent: false, conversationId: null, schedule: "", delaySeconds: 1, nextRunAt: null, completion: "save", timeoutSeconds: 900, createdAt: 1, updatedAt: 1 };
}
it("isolates family keys and returns detached configuration", async () => {
  database = new SharedDatabase(openDatabase(":memory:"));
  await database.documents(async (tx) => {
    await putSubagentDefinition(tx, definition("worker-a", "agent-a"));
    await putSubagentDefinition(tx, definition("worker-b", "agent-b"));
  });
  const a = await database.documents((tx) => readSubagentDefinitions(tx, "agent-a"));
  expect(a.map((row) => row.id)).toEqual(["worker-a"]);
  a[0]!.name = "Not saved";
  expect((await database.documents((tx) => readSubagentDefinitions(tx, "agent-a")))[0]!.name).toBe("worker-a");
  expect((await database.documents((tx) => readSubagentDefinitions(tx, "agent-b")))[0]!.id).toBe("worker-b");
});
it("keeps activation windows through unrelated edits and renews removed subscriptions", async () => {
  database = new SharedDatabase(openDatabase(":memory:"));
  const row = definition("worker", "agent");
  await database.documents((tx) => putSubagentDefinition(tx, row));
  await database.documents((tx) => putSubagentDefinition(tx, { ...row, name: "Renamed", updatedAt: 2 }));
  expect((await database.documents((tx) => readWorkerSubscriptions(tx, "agent")))[0]!.activatedAt).toBe(1);
  await database.documents((tx) => putSubagentDefinition(tx, { ...row, enabled: false, updatedAt: 3 }));
  await database.documents((tx) => putSubagentDefinition(tx, { ...row, updatedAt: 4 }));
  expect((await database.documents((tx) => readWorkerSubscriptions(tx, "agent")))[0]!.activatedAt).toBe(4);
});
it("rejects competing active runs and rolls back the failed transaction", async () => {
  database = new SharedDatabase(openDatabase(":memory:"));
  const config = definition("worker", "agent");
  await database.documents((tx) => putSubagentDefinition(tx, config));
  const run = { id: "run-a", agentId: "agent", subagentId: "worker", requestId: "request-a", parentRunId: null, childLabel: null, instrument: null, startHash: null, source: "manual" as const, task: "Inspect", config, status: "queued" as const, phase: "queued" as const, deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null, result: "", createdAt: 1, finishedAt: null, reportedAt: null };
  await database.documents((tx) => putSubagentRun(tx, run));
  await expect(database.documents((tx) => putSubagentRun(tx, { ...run, id: "run-b", requestId: "request-b" }))).rejects.toThrow("active run");
  expect((await database.documents((tx) => readSubagentRuns(tx, "agent"))).map((row) => row.id)).toEqual(["run-a"]);
});

function runRow(config: SubagentRow, id: string, patch: Partial<SubagentRun> = {}): SubagentRun {
  return { id, agentId: config.agentId, subagentId: config.id, requestId: id, parentRunId: null, childLabel: null, instrument: null, startHash: null, source: "manual", task: "Inspect", config, status: "completed", phase: "settled", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null, result: "", createdAt: 1, finishedAt: 2, reportedAt: 2, ...patch };
}
function requestRow(config: SubagentRow, id: string): WorkerRequest {
  return { id, agentId: config.agentId, subagentId: config.id, eventKey: id, payload: { intent: "evaluation", reason: "delegation", task: "Inspect", callerSubagentId: null, callerRunId: null, researchRefs: [] }, createdAt: 1, runId: null, discardedReason: null };
}
it("appends into a realistic backlog without reading historical payloads, and idle scheduler indexes read none", async () => {
  database = new SharedDatabase(openDatabase(":memory:"));
  const config = definition("worker", "agent");
  await database.documents(async (tx) => {
    await putSubagentDefinition(tx, config);
    for (let i = 0; i < 1000; i++) {
      await putSubagentRun(tx, runRow(config, "run-" + i));
      await putWorkerRequest(tx, { ...requestRow(config, "request-" + i), discardedReason: "Expired" });
    }
  });
  let payloadReads = 0;
  const counted = (tx: Tx) => new Proxy(tx, { get(target, property) {
    if (property !== "doc") return Reflect.get(target, property);
    return (...args: unknown[]) => { if (args[0] === SubagentRunDoc || args[0] === WorkerRequestDoc) payloadReads++; return Reflect.apply(target.doc, target, args); };
  } });
  await database.documents(async (tx) => {
    const measured = counted(tx);
    expect(await readRecoverableSubagentRuns(measured, "agent")).toEqual([]);
    expect((await measured.doc(AgentRunLifecycleDoc, "agent", null)).pendingWorkerIds).toEqual([]);
  });
  expect(payloadReads).toBe(0);
  await database.documents(async (tx) => {
    const measured = counted(tx);
    await putSubagentRun(measured, runRow(config, "next-run"));
    await putWorkerRequest(measured, requestRow(config, "next-request"));
  });
  expect(payloadReads).toBeLessThanOrEqual(4);
  expect((await database.documents((tx) => getSubagentRunByRequest(tx, "agent", "run-999")))?.id).toBe("run-999");
  expect((await database.documents((tx) => getWorkerRequestByEvent(tx, "agent", "worker", "request-999")))?.id).toBe("request-999");
});
it("maintains lifecycle, parent, event and deletion indexes in the same transaction", async () => {
  database = new SharedDatabase(openDatabase(":memory:"));
  const config = definition("worker", "agent");
  const root = runRow(config, "parent", { status: "running", phase: "executing", reportedAt: null });
  await database.documents(async (tx) => { await putSubagentDefinition(tx, config); await putSubagentRun(tx, root); await putWorkerRequest(tx, requestRow(config, "event")); });
  await expect(database.documents((tx) => putWorkerRequest(tx, { ...requestRow(config, "different"), eventKey: "event" }))).rejects.toThrow("already exists");
  await database.documents(async (tx) => { for (let i = 0; i < 32; i++) await putSubagentRun(tx, runRow(config, "child-" + i, { parentRunId: root.id })); });
  await expect(database.documents((tx) => putSubagentRun(tx, runRow(config, "overflow", { parentRunId: root.id })))).rejects.toThrow("32 children");
  expect(await database.documents(async (tx) => (await readSubagentChildRuns(tx, root.id)).length)).toBe(32);
  await database.documents(async (tx) => { await putSubagentRun(tx, { ...root, status: "completed", phase: "settled" }); await putWorkerRequest(tx, { ...requestRow(config, "event"), runId: root.id }); });
  expect(await database.documents((tx) => readActiveSubagentRuns(tx, "agent"))).toEqual([]);
  expect(await database.documents((tx) => readWorkerPendingRequests(tx, "worker"))).toEqual([]);
  expect(await database.documents(async (tx) => (await readRecoverableSubagentRuns(tx, "agent")).map((row) => row.id))).toEqual([root.id]);
  await database.documents((tx) => putSubagentRun(tx, { ...root, status: "completed", phase: "settled", reportedAt: 3 }));
  expect(await database.documents((tx) => readRecoverableSubagentRuns(tx, "agent"))).toEqual([]);
  await database.documents((tx) => deleteSubagentDocuments(tx, "agent"));
  await database.documents(async (tx) => { await putSubagentDefinition(tx, config); await putSubagentRun(tx, root); await putWorkerRequest(tx, requestRow(config, "event")); });
  expect((await database.documents((tx) => getSubagentRunByRequest(tx, "agent", root.requestId)))?.id).toBe(root.id);
});
