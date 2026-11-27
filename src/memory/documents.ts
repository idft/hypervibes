import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { MemoryDetail, MemoryKind } from "./memory-contracts.js";
export type MemoryPublication = {
  number: number; status: string; kind: MemoryKind; topic: string; instrument: string | null; interval: string | null; summary: string; content: string; payload: string;
  created_at: number; evidence_as_of: number | null; valid_until: number | null; producer_subagent_id: string | null; source_run_id: string | null;
  conversation_id: number | null; tool_task_id: number | null;
  links: { target_number: number; relation: MemoryDetail["links"][number]["relation"] }[]; artifactIds: string[];
  retracted_at: number | null; retraction_reason: string | null;
}

export const memoryDocuments = defineDocFamily({kind: "hv.memory", scope: "session", family: true, version: 1, initial: (_seed: null): {nextNumber: number; publications: MemoryPublication[]; operations: Record<string, {request_hash: string; operation_kind: string; result: string; created_at: number}>} => { void _seed; return {nextNumber: 1, publications: [], operations: {}}; }, checkpointWhen: () => true});

/** Remove all Agent-owned memory and operation receipts during Agent deletion. */
export async function deleteMemoryDocuments(tx: Tx, agentId: string) { await tx.retireDoc(memoryDocuments,agentId); }
