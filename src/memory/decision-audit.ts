import { copyDocumentValue } from "../db/document-value.js";
import type { Tx } from "@earendil-works/pi-durable";
import { getAgent } from "../db/agent-schema.js";
import { journalRows, journalEntry } from "../hyperliquid/journal-documents.js";
import { orderDocuments } from "../hyperliquid/orders/order-store.js";
import { memoryDocuments } from "./documents.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { AgentError } from "../agents/agent-input.js";
import { integer } from "./validation.js";
import { timestamp, type FillAttribution } from "./memory-contracts.js";
interface FillRow { id: string; time: number; oid: string | null; cloid: string | null }
async function account(tx: Tx, agentId: string) {
  const agent = await getAgent(tx,agentId);
  if (!agent?.tradingAccountAddress) throw new AgentError("Agent has no assigned trading account",409);
  return agent.tradingAccountAddress.toLowerCase();
}
function fillRow(row: {id: string; time: number; data: string}): FillRow {
  const data = JSON.parse(row.data) as {raw?: {oid?: number; cloid?: string}};
  return {id: row.id,time: row.time,oid: data.raw?.oid === undefined ? null : String(data.raw.oid),cloid: data.raw?.cloid ?? null};
}
export async function attributeFills(tx: Tx, agentId: string, owner: string, rows: FillRow[]): Promise<FillAttribution[]> {
  const results = [];
  for (const row of rows) {
    const cloid = row.cloid && /^0x[0-9a-fA-F]{32}$/.test(row.cloid) ? row.cloid : null;
    const oid = row.oid && /^[1-9][0-9]{0,15}$/.test(row.oid) && Number.isSafeInteger(Number(row.oid)) ? row.oid : null;
    const candidates = (await orderDocuments(tx)).filter(doc => doc.request?.agentId === agentId && doc.request.account === owner && ["submit","close_position"].includes(doc.request.kind) && doc.items.some(item => cloid !== null && item.cloid === cloid || oid !== null && item.oid === oid));
    candidates.sort((a,b) => Number(b.items.some(item => item.cloid === cloid && cloid !== null))-Number(a.items.some(item => item.cloid === cloid && cloid !== null)) || b.request!.createdAt-a.request!.createdAt || b.request!.id.localeCompare(a.request!.id));
    const match = candidates[0], request = match?.request;
    const decisionRef = request ? (JSON.parse(request.input) as {decision_ref?: string}).decision_ref : null;
    const memories = (await tx.doc(memoryDocuments,agentId,null)).publications;
    const local = request ? {request_key: request.requestKey,decision_ref: memories.some(row => row.kind === "decision" && `m${row.number}` === decisionRef) ? decisionRef! : null} : null;
    const provenance = match?.provenance;
    const origin = provenance ? {producerSubagentId: provenance.producerSubagentId,sourceRunId: provenance.sourceRunId,conversationId: provenance.conversationId,toolTaskId: provenance.toolTaskId} : null;
    results.push({ fillId: row.id, time: row.time, exchangeOid: oid, requestId: local?.request_key ?? null, decisionRef: local?.decision_ref ?? null, origin: origin ?? null });
  }
  return copyDocumentValue(results);
}
const coverage = "Local order matches only, Agent/account-scoped. Decision refs are optional model-authored audit links, not verified approval. External/unmatched fills remain unattributed, not evidence of absent rationale.";
export async function windowFillAudit(db: SharedDatabase, agentId: string, start: number, end: number, limit = 25, before?: { time: number; id: string }) {
  timestamp(start); timestamp(end); integer(limit, 1, 50, "fill audit page size");
  if (end <= start || end - start > 90 * 86400_000 || (before && (!Number.isSafeInteger(before.time) || before.id.length > 128))) throw new AgentError("Invalid bounded fill audit window/cursor");
  return db.documents(async (tx) => {
    const owner = await account(tx, agentId);
    const {rows: entries} = await journalRows(tx,owner,row => row.kind === "fill" && row.active && row.time >= start && row.time < end && (row.time < (before?.time ?? end) || row.time === before?.time && row.id < before.id),{descending: true,limit: limit+1});
    const rows = entries.map(fillRow);
    const tail = rows[limit - 1];
    return { items: await attributeFills(tx, agentId, owner, rows.slice(0, limit)), next: rows.length > limit && tail ? { time: tail.time, id: tail.id } : null, coverage };
  });
}
export async function journalDecisionAudit(db: SharedDatabase, agentId: string, targetId: string) {
  if (!targetId || targetId.length > 128) throw new AgentError("Invalid journal target");
  return db.documents(async (tx) => {
    const owner = await account(tx, agentId);
    const target = (await journalEntry(tx,owner,targetId)).value;
    if (!target) throw new AgentError("Journal target not found in this Agent",404);
    const parts = target.kind === "trade" ? (JSON.parse(target.data) as {parts: {eventId: string}[]}).parts : [];
    const linked = await Promise.all([...new Set(parts.map(part => part.eventId))].map(async id => (await journalEntry(tx,owner,id)).value));
    const rows = target.kind === "fill" ? [fillRow(target)] : linked.filter(row => row?.kind === "fill").map(row => fillRow(row!)).sort((a,b) => a.time-b.time || a.id.localeCompare(b.id)).slice(0,51);
    return { items: await attributeFills(tx, agentId, owner, rows.slice(0, 50)), truncated: rows.length > 50, coverage };
  });
}