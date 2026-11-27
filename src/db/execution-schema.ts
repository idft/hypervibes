import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { RunContext } from "../agents/execution-context-contracts.js";

/** Immutable admission snapshot, stored with the application domain. */
export const runContextDocuments = defineDocFamily<{ context: RunContext | null }, null>({
  kind: "hv.run-context", version: 1, scope: "session", family: true,
  initial: () => ({ context: null }), checkpointWhen: () => true,
});

/** Call before deleting the agent run index, in the same application commit. */
export async function deleteExecutionContexts(tx: Tx, agentId: string, runIds: readonly string[]): Promise<void> {
  for (const runId of runIds) await tx.retireDoc(runContextDocuments, runContextKey(agentId, runId));
}

export function runContextKey(agentId: string, runId: string): string {
  return JSON.stringify([agentId, runId]);
}
