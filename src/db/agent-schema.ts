import { defineDoc, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { copyDocumentValue } from "./document-value.js";

export type AgentRow = {
  id: string; userId: string; name: string; creationRequestId: string;
  state: "provisioning" | "ready" | "failed" | "stopping" | "stopped";
  enabled: boolean; conversationId: number | null;
  initialProvider: string | null; initialModelId: string | null; error: string | null;
  tradingAccountAddress: string | null; createdAt: number; updatedAt: number;
};
export const AgentDoc = defineDocFamily<{ row: AgentRow | null }, null>({
  kind: "hv.agent", version: 1, family: true, scope: "session",
  initial: () => ({ row: null }), checkpointWhen: () => true,
});
export const AgentIndex = defineDoc<{ ids: string[]; owners: Record<string, string[]>; requests: Record<string, string>; accounts: Record<string, string> }>({
  kind: "hv.agent-index", version: 1, scope: "session",
  initial: () => ({ ids: [], owners: {}, requests: {}, accounts: {} }), checkpointWhen: () => true,
});
export async function getAgent(tx: Tx, id: string): Promise<AgentRow | undefined> {
  if (!(await tx.doc(AgentIndex)).ids.includes(id)) return undefined;
  const row = (await tx.doc(AgentDoc, id, null)).row;
  return row ? copyDocumentValue(row) : undefined;
}
export async function listAgents(tx: Tx, userId?: string): Promise<AgentRow[]> {
  const index = await tx.doc(AgentIndex);
  const ids = userId === undefined ? index.ids : index.owners[userId] ?? [];
  const rows = await Promise.all(ids.map((id) => getAgent(tx, id)));
  return rows.filter((row): row is AgentRow => row !== undefined).sort((a, b) => b.createdAt - a.createdAt);
}
type AgentUpdate = Partial<Omit<AgentRow, "id" | "userId" | "creationRequestId" | "createdAt">>;
export async function updateAgent(tx: Tx, id: string, patch: AgentUpdate) {
  const index = await tx.doc(AgentIndex);
  if (!index.ids.includes(id)) return;
  const doc = await tx.doc(AgentDoc, id, null);
  if (!doc.row) throw new Error("Agent index points to an absent record");
  const account = patch.tradingAccountAddress;
  if (account !== undefined && account !== doc.row.tradingAccountAddress) {
    if (account && index.accounts[account] && index.accounts[account] !== id) throw new Error("Trading account already assigned");
    if (doc.row.tradingAccountAddress) delete index.accounts[doc.row.tradingAccountAddress];
    if (account) index.accounts[account] = id;
  }
  Object.assign(doc.row, patch);
}
export async function insertAgent(tx: Tx, row: AgentRow): Promise<AgentRow> {
  const index = await tx.doc(AgentIndex);
  const key = JSON.stringify([row.userId, row.creationRequestId]);
  const previous = index.requests[key];
  if (previous) return (await getAgent(tx, previous))!;
  if (index.ids.includes(row.id)) throw new Error("Agent ID already exists");
  if (row.tradingAccountAddress && index.accounts[row.tradingAccountAddress]) throw new Error("Trading account already assigned");
  (await tx.doc(AgentDoc, row.id, null)).row = row;
  index.ids.push(row.id);
  if (!index.owners[row.userId]) index.owners[row.userId] = [];
  index.owners[row.userId]!.push(row.id);
  index.requests[key] = row.id;
  if (row.tradingAccountAddress) index.accounts[row.tradingAccountAddress] = row.id;
  return row;
}
export async function deleteAgent(tx: Tx, id: string) {
  const row = await getAgent(tx, id);
  if (!row) return;
  const index = await tx.doc(AgentIndex);
  index.ids = index.ids.filter((key) => key !== id);
  index.owners[row.userId] = (index.owners[row.userId] ?? []).filter((key) => key !== id);
  delete index.requests[JSON.stringify([row.userId, row.creationRequestId])];
  if (row.tradingAccountAddress) delete index.accounts[row.tradingAccountAddress];
  await tx.retireDoc(AgentDoc, id);
}
