import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { memoryDocuments } from "./documents.js";
import { getAgent } from "../db/agent-schema.js";
import { readSubagentDefinitions, readSubagentRuns } from "../agents/subagent-documents.js";
import { AgentError } from "../agents/agent-input.js";
import { canonical } from "../canonical.js";
import { text } from "./validation.js";
import type { ConfigurationToolName } from "../agents/configuration-contracts.js";

/** Server-only identity. Never deserialize this structure from model or HTTP input. */
export interface MemoryActor {
  agentId: string; userId: string | null; subagentId: string | null; runId: string | null;
  conversationId: number | null; toolTaskId: number | null;
}
export type MemoryCapability = ConfigurationToolName | "publish_research" | "record_trade_decision" | "publish_review" | "append_insight" | "replace_insights" | "send_notification";
/** Resolves saved identity/permissions; models cannot supply this authority. */
export type MemoryAuthorization = (tx: Tx, actor: MemoryActor, capability: MemoryCapability, targetWorkerId?: string | null) => Promise<void>;
export function requestHash(actor: MemoryActor, operation: string, input: unknown): string {
  return createHash("sha256").update(canonical({ actor, operation, input })).digest("hex");
}
export async function operationReplay<T>(tx: Tx, actor: MemoryActor, key: string, kind: string, hash: string): Promise<T | undefined> {
  text(key, 200, "operation key");
  const row = (await tx.doc(memoryDocuments, actor.agentId, null)).operations[JSON.stringify(key)];
  if (!row) return undefined;
  if (row.request_hash !== hash || row.operation_kind !== kind) throw new AgentError("Operation key reused with different arguments or actor", 409);
  return JSON.parse(row.result) as T;
}
export async function saveOperation<T>(tx: Tx, actor: MemoryActor, key: string, kind: string, hash: string, result: T, now: number): Promise<T> {
  (await tx.doc(memoryDocuments, actor.agentId, null)).operations[JSON.stringify(key)] = {request_hash: hash, operation_kind: kind, result: JSON.stringify(result), created_at: now};
  return result;
}
/** Call after receipt lookup: successful effects remain replayable after their run finished. */
export async function assertActiveActor(tx: Tx, actor: MemoryActor) {
  const owner = await getAgent(tx, actor.agentId);
  if (!owner) throw new AgentError("Agent not found", 404);
  if (owner.state === "stopping" || owner.state === "stopped") throw new AgentError("Agent is being deleted", 409);
  if (actor.userId && actor.userId !== owner.userId) throw new AgentError("Agent not found", 404);
  if (actor.subagentId && !owner.enabled) throw new AgentError("Agent is disabled", 409);
  if (actor.runId) {
    if (!actor.subagentId) throw new AgentError("Missing run producer", 403);
    const runs = await readSubagentRuns(tx,actor.agentId);
    const run = runs.find(row => row.id === actor.runId && row.subagentId === actor.subagentId);
    const parent = run?.parentRunId ? runs.find(row => row.id === run.parentRunId) : null;
    if (!run || !["queued", "running"].includes(run.status) || run.phase === "settled" || (run.parentRunId !== null && (!parent || !["queued", "running"].includes(parent.status) || parent.phase === "settled")) || (run.conversationId !== null && run.conversationId !== actor.conversationId)) throw new AgentError("Run is no longer active or does not match execution", 409);
  } else if (actor.subagentId) {
    const root = (await readSubagentDefinitions(tx,actor.agentId)).find(row => row.id === actor.subagentId && row.kind === "orchestrator" && !row.archived);
    if (!root) throw new AgentError("Invalid root producer", 403);
  } else if (!actor.userId) throw new AgentError("Unverified actor", 403);
}
