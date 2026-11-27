import { randomUUID } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { getAgent, listAgents } from "../db/agent-schema.js";
import { getWorkerRequestByEvent, putWorkerRequest, readSubagentDefinitions, readWorkerSubscriptions } from "./subagent-documents.js";
import type { WorkerRequestPayload } from "./worker-triggers.js";

/** Uses the source application transaction, never an agent harness transaction. */
export async function enqueueWorkerEvent(tx: Tx, agentId: string, eventKey: string, payload: WorkerRequestPayload, occurredAt = Date.now()) {
  const agent = await getAgent(tx, agentId);
  if (!agent?.enabled || agent.state !== "ready") return;
  const definitions = await readSubagentDefinitions(tx, agentId);
  const subscriptions = await readWorkerSubscriptions(tx, agentId);
  const sourceId = payload.reason === "research" ? payload.callerSubagentId ?? "" : "";
  for (const target of definitions) {
    if (target.kind !== "worker" || !target.enabled || target.archived) continue;
    if (!subscriptions.some((item) => item.subagentId === target.id && item.eventType === payload.reason && item.sourceId === sourceId && item.activatedAt <= occurredAt)) continue;
    if (await getWorkerRequestByEvent(tx, agentId, target.id, eventKey)) continue;
    await putWorkerRequest(tx, { id: randomUUID(), agentId, subagentId: target.id, eventKey, payload, createdAt: Date.now(), runId: null, discardedReason: null });
  }
}

export async function enqueueAccountEvent(tx: Tx, account: string, key: string, reason: "fill" | "order_status", task: string, occurredAt: number) {
  for (const agent of await listAgents(tx)) {
    if (agent.tradingAccountAddress !== account.toLowerCase() || agent.state === "stopping" || agent.state === "stopped") continue;
    await enqueueWorkerEvent(tx, agent.id, key, { intent: "account_event", reason, task, callerSubagentId: null, callerRunId: null, researchRefs: [] }, occurredAt);
  }
}
