import { copyDocumentValue } from "../db/document-value.js";
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { AgentError } from "./agent-input.js";
import type { SubagentRow, SubagentRun, WorkerRequest, WorkerSubscription } from "../db/subagent-schema.js";

/** Whole-Agent deletion only. The caller must remove cross-domain evidence in this application transaction. */
export async function deleteSubagentDocuments(tx: Tx, agentId: string): Promise<void> {
  const index = await tx.doc(SubagentIndexDoc, agentId, null);
  for (const id of index.requestIds) {
    const row = (await tx.doc(WorkerRequestDoc, id, null)).value;
    if (row) await tx.retireDoc(WorkerEventKeyDoc, key(agentId, row.subagentId, row.eventKey));
    await tx.retireDoc(WorkerRequestDoc, id);
  }
  for (const id of index.runIds) {
    const row = (await tx.doc(SubagentRunDoc, id, null)).value;
    if (row) await tx.retireDoc(RunRequestKeyDoc, key(agentId, row.requestId));
    await tx.retireDoc(RunChildrenDoc, id);
    await tx.retireDoc(SubagentRunDoc, id);
  }
  for (const id of index.definitionIds) { await tx.retireDoc(WorkerHistoryDoc, id); await tx.retireDoc(SubagentDefinitionDoc, id); }
  await tx.retireDoc(AgentRunLifecycleDoc, agentId);
  await tx.retireDoc(WorkerSubscriptionsDoc, agentId);
  await tx.retireDoc(SubagentIndexDoc, agentId);
}
/** Separate documents keep configuration, run history and inbox payloads bounded. */
export const SubagentDefinitionDoc = defineDocFamily<{ value: SubagentRow | null }, null>({
  kind: "hv.subagent-definition", version: 1, family: true, scope: "session",
  initial: () => ({ value: null }), checkpointWhen: () => false,
});
export const SubagentRunDoc = defineDocFamily<{ value: SubagentRun | null }, null>({
  kind: "hv.subagent-run", version: 1, family: true, scope: "session",
  initial: () => ({ value: null }), checkpointWhen: () => false,
});
export const WorkerRequestDoc = defineDocFamily<{ value: WorkerRequest | null }, null>({
  kind: "hv.worker-request", version: 1, family: true, scope: "session",
  initial: () => ({ value: null }), checkpointWhen: () => false,
});
export const WorkerSubscriptionsDoc = defineDocFamily<{ rows: WorkerSubscription[] }, null>({
  kind: "hv.worker-subscriptions", version: 1, family: true, scope: "session",
  initial: () => ({ rows: [] }), checkpointWhen: () => false,
});
export async function readWorkerSubscriptions(tx: Tx, agentId: string): Promise<WorkerSubscription[]> {
  return copyDocumentValue((await tx.doc(WorkerSubscriptionsDoc, agentId, null)).rows);
}
async function synchronizeSubscriptions(tx: Tx, row: SubagentRow) {
  const doc = await tx.doc(WorkerSubscriptionsDoc, row.agentId, null);
  const desired: Array<{ eventType: string; sourceId: string }> = [];
  if (row.kind === "worker" && row.enabled && !row.archived && row.triggers.inboxEnabled) {
    for (const sourceId of row.triggers.researchSources) desired.push({ eventType: "research", sourceId });
    if (row.triggers.fills) desired.push({ eventType: "fill", sourceId: "" });
    if (row.triggers.orderChanges) desired.push({ eventType: "order_status", sourceId: "" });
  }
  const previous = doc.rows.filter((item) => item.subagentId === row.id);
  doc.rows = doc.rows.filter((item) => item.subagentId !== row.id);
  for (const item of desired) {
    const existing = previous.find((old) => old.eventType === item.eventType && old.sourceId === item.sourceId);
    doc.rows.push(existing ?? { ...item, subagentId: row.id, activatedAt: row.updatedAt });
  }
}
/** IDs preserve insertion order. Payloads never accumulate in this index. */
export const SubagentIndexDoc = defineDocFamily<{ definitionIds: string[]; runIds: string[]; requestIds: string[] }, null>({
  kind: "hv.subagent-index", version: 1, family: true, scope: "session",
  initial: () => ({ definitionIds: [], runIds: [], requestIds: [] }), checkpointWhen: () => false,
});
export async function readSubagentDefinitions(tx: Tx, agentId: string): Promise<SubagentRow[]> {
  const index = await tx.doc(SubagentIndexDoc, agentId, null);
  const values = await Promise.all(index.definitionIds.map(async (id) => (await tx.doc(SubagentDefinitionDoc, id, null)).value));
  return copyDocumentValue(values.filter((value): value is SubagentRow => value !== null && value.agentId === agentId));
}
export async function readSubagentRuns(tx: Tx, agentId: string): Promise<SubagentRun[]> {
  const index = await tx.doc(SubagentIndexDoc, agentId, null);
  const values = await Promise.all(index.runIds.map(async (id) => (await tx.doc(SubagentRunDoc, id, null)).value));
  return copyDocumentValue(values.filter((value): value is SubagentRun => value !== null && value.agentId === agentId));
}
export async function readWorkerRequests(tx: Tx, agentId: string): Promise<WorkerRequest[]> {
  const index = await tx.doc(SubagentIndexDoc, agentId, null);
  const values = await Promise.all(index.requestIds.map(async (id) => (await tx.doc(WorkerRequestDoc, id, null)).value));
  return copyDocumentValue(values.filter((value): value is WorkerRequest => value !== null && value.agentId === agentId));
}
/** One key per uniqueness constraint: no history payload reads on append. */
export const RunRequestKeyDoc = defineDocFamily<{ id: string | null }, null>({ kind: "hv.run-request-key", version: 1, family: true, scope: "session", initial: () => ({ id: null }), checkpointWhen: () => false });
export const WorkerEventKeyDoc = defineDocFamily<{ id: string | null }, null>({ kind: "hv.worker-event-key", version: 1, family: true, scope: "session", initial: () => ({ id: null }), checkpointWhen: () => false });
export const WorkerHistoryDoc = defineDocFamily<{ runIds: string[]; requestIds: string[]; pendingRequestIds: string[]; activeRootId: string | null; rootRuns: Record<string, { createdAt: number; status: string }> }, null>({ kind: "hv.worker-history", version: 1, family: true, scope: "session", initial: () => ({ runIds: [], requestIds: [], pendingRequestIds: [], activeRootId: null, rootRuns: {} }), checkpointWhen: () => false });
export const RunChildrenDoc = defineDocFamily<{ ids: string[] }, null>({ kind: "hv.run-children", version: 1, family: true, scope: "session", initial: () => ({ ids: [] }), checkpointWhen: () => false });
export const AgentRunLifecycleDoc = defineDocFamily<{ activeIds: string[]; recoveryIds: string[]; pendingWorkerIds: string[]; orchestratorId: string | null }, null>({ kind: "hv.agent-run-lifecycle", version: 1, family: true, scope: "session", initial: () => ({ activeIds: [], recoveryIds: [], pendingWorkerIds: [], orchestratorId: null }), checkpointWhen: () => false });
const key = (...parts: string[]) => JSON.stringify(parts);
const active = (row: SubagentRun) => row.status === "queued" || row.status === "running";
function membership(ids: string[], id: string, present: boolean) { const position = ids.indexOf(id); if (present && position < 0) ids.push(id); else if (!present && position >= 0) ids.splice(position, 1); }
async function runsByIds(tx: Tx, ids: readonly string[]) { const rows = await Promise.all(ids.map(async (id) => (await tx.doc(SubagentRunDoc, id, null)).value)); return copyDocumentValue(rows.filter((row): row is SubagentRun => row !== null)); }
export async function readActiveSubagentRuns(tx: Tx, agentId: string) { return runsByIds(tx, (await tx.doc(AgentRunLifecycleDoc, agentId, null)).activeIds); }
export async function readRecoverableSubagentRuns(tx: Tx, agentId: string) { return runsByIds(tx, (await tx.doc(AgentRunLifecycleDoc, agentId, null)).recoveryIds); }
export async function readSubagentChildRuns(tx: Tx, parentId: string) { return runsByIds(tx, (await tx.doc(RunChildrenDoc, parentId, null)).ids); }
export async function readWorkerRuns(tx: Tx, workerId: string) { return runsByIds(tx, (await tx.doc(WorkerHistoryDoc, workerId, null)).runIds); }
function newestRoots(roots: Record<string, { createdAt: number; status: string }>) { return Object.entries(roots).sort(([a, x], [b, y]) => y.createdAt - x.createdAt || b.localeCompare(a)); }
export async function readWorkerRootPage(tx: Tx, workerId: string, page: number, size: number) {
  const roots = newestRoots((await tx.doc(WorkerHistoryDoc, workerId, null)).rootRuns);
  const total = roots.length;
  const selectedPage = Math.max(1, Math.min(page, Math.max(1, Math.ceil(total / size))));
  return { total, rows: await runsByIds(tx, roots.slice((selectedPage - 1) * size, selectedPage * size).map(([id]) => id)) };
}
export async function readWorkerDashboardRuns(tx: Tx, workerId: string) {
  const roots = newestRoots((await tx.doc(WorkerHistoryDoc, workerId, null)).rootRuns);
  const latest = roots[0];
  if (!latest) return [];
  const ids = [latest[0]];
  if (latest[1].status === "queued" || latest[1].status === "running") { const previous = roots.find(([, row]) => row.status !== "queued" && row.status !== "running"); if (previous) ids.push(previous[0]); }
  return runsByIds(tx, ids);
}
export async function readWorkerPendingRequests(tx: Tx, workerId: string): Promise<WorkerRequest[]> { const ids = (await tx.doc(WorkerHistoryDoc, workerId, null)).pendingRequestIds; const rows = await Promise.all(ids.map(async (id) => (await tx.doc(WorkerRequestDoc, id, null)).value)); return copyDocumentValue(rows.filter((row): row is WorkerRequest => row !== null)); }
export async function getSubagentRunByRequest(tx: Tx, agentId: string, requestId: string) { const id = (await tx.doc(RunRequestKeyDoc, key(agentId, requestId), null)).id; return id === null ? null : copyDocumentValue((await tx.doc(SubagentRunDoc, id, null)).value); }
export async function getWorkerRequestByEvent(tx: Tx, agentId: string, workerId: string, eventKey: string) { const id = (await tx.doc(WorkerEventKeyDoc, key(agentId, workerId, eventKey), null)).id; return id === null ? null : copyDocumentValue((await tx.doc(WorkerRequestDoc, id, null)).value); }
export async function putSubagentDefinition(tx: Tx, row: SubagentRow): Promise<void> {
  const previous = (await tx.doc(SubagentDefinitionDoc, row.id, null)).value;
  if (previous && (previous.agentId !== row.agentId || previous.kind !== row.kind)) throw new AgentError("Worker ownership cannot change", 409);
  if (row.kind === "orchestrator") {
    if (!row.enabled || row.archived || row.schedule !== "") throw new AgentError("Orchestrator is protected", 409);
    const lifecycle = await tx.doc(AgentRunLifecycleDoc, row.agentId, null);
    if (lifecycle.orchestratorId !== null && lifecycle.orchestratorId !== row.id) throw new AgentError("Agent already has an orchestrator", 409);
    lifecycle.orchestratorId = row.id;
  }
  const index = await tx.doc(SubagentIndexDoc, row.agentId, null);
  if (!previous) index.definitionIds.push(row.id);
  await synchronizeSubscriptions(tx, row);
  (await tx.doc(SubagentDefinitionDoc, row.id, null)).value = copyDocumentValue(row);
}
export async function putSubagentRun(tx: Tx, row: SubagentRun): Promise<void> {
  if (!["queued", "executing", "waiting", "settled"].includes(row.phase)) throw new AgentError("Invalid run phase", 409);
  if (!["queued", "running", "completed", "failed", "cancelled", "skipped"].includes(row.status)) throw new AgentError("Invalid run status", 409);
  if (!["manual", "schedule", "delegation", "event"].includes(row.source)) throw new AgentError("Invalid run source", 409);
  const previous = (await tx.doc(SubagentRunDoc, row.id, null)).value;
  if (previous && (previous.agentId !== row.agentId || previous.subagentId !== row.subagentId || previous.parentRunId !== row.parentRunId || previous.requestId !== row.requestId)) throw new AgentError("Run ownership cannot change", 409);
  const definition = (await tx.doc(SubagentDefinitionDoc, row.subagentId, null)).value;
  if (!definition || definition.agentId !== row.agentId) throw new AgentError("Subagent not found in this Agent", 404);
  const request = await tx.doc(RunRequestKeyDoc, key(row.agentId, row.requestId), null);
  if (request.id !== null && request.id !== row.id) throw new AgentError("Run request already exists", 409);
  const history = await tx.doc(WorkerHistoryDoc, row.subagentId, null);
  if (row.parentRunId) {
    const parent = (await tx.doc(SubagentRunDoc, row.parentRunId, null)).value;
    if (!parent || parent.agentId !== row.agentId || parent.subagentId !== row.subagentId || parent.parentRunId !== null || parent.id === row.id) throw new AgentError("Invalid parent run", 409);
    const children = await tx.doc(RunChildrenDoc, parent.id, null);
    if (!previous) { if (children.ids.length >= 32) throw new AgentError("A run can have at most 32 children", 409); children.ids.push(row.id); }
  } else {
    if (active(row) && history.activeRootId !== null && history.activeRootId !== row.id) {
      const current = (await tx.doc(SubagentRunDoc, history.activeRootId, null)).value;
      if (current && active(current)) throw new AgentError("Subagent already has an active run", 409);
    }
    if (active(row)) history.activeRootId = row.id;
    else if (history.activeRootId === row.id) history.activeRootId = null;
  }
  if (row.parentRunId === null) history.rootRuns[row.id] = { createdAt: row.createdAt, status: row.status };
  request.id = row.id;
  const lifecycle = await tx.doc(AgentRunLifecycleDoc, row.agentId, null);
  membership(lifecycle.activeIds, row.id, active(row));
  membership(lifecycle.recoveryIds, row.id, active(row) || row.reportedAt === null);
  if (!previous) { (await tx.doc(SubagentIndexDoc, row.agentId, null)).runIds.push(row.id); history.runIds.push(row.id); }
  (await tx.doc(SubagentRunDoc, row.id, null)).value = copyDocumentValue(row);
}
export async function putWorkerRequest(tx: Tx, row: WorkerRequest): Promise<void> {
  const previous = (await tx.doc(WorkerRequestDoc, row.id, null)).value;
  if (previous && (previous.agentId !== row.agentId || previous.subagentId !== row.subagentId || previous.eventKey !== row.eventKey)) throw new AgentError("Request ownership cannot change", 409);
  const definition = (await tx.doc(SubagentDefinitionDoc, row.subagentId, null)).value;
  if (!definition || definition.agentId !== row.agentId) throw new AgentError("Worker request target not found", 404);
  if (row.runId) { const run = (await tx.doc(SubagentRunDoc, row.runId, null)).value; if (!run || run.agentId !== row.agentId || run.subagentId !== row.subagentId) throw new AgentError("Worker request run mismatch", 409); }
  const event = await tx.doc(WorkerEventKeyDoc, key(row.agentId, row.subagentId, row.eventKey), null);
  if (event.id !== null && event.id !== row.id) throw new AgentError("Worker event already exists", 409);
  event.id = row.id;
  const history = await tx.doc(WorkerHistoryDoc, row.subagentId, null);
  if (!previous) { (await tx.doc(SubagentIndexDoc, row.agentId, null)).requestIds.push(row.id); history.requestIds.push(row.id); }
  membership(history.pendingRequestIds, row.id, row.runId === null && row.discardedReason === null);
  membership((await tx.doc(AgentRunLifecycleDoc, row.agentId, null)).pendingWorkerIds, row.subagentId, history.pendingRequestIds.length > 0);
  (await tx.doc(WorkerRequestDoc, row.id, null)).value = copyDocumentValue(row);
}
