import { copyDocumentValue } from "../db/document-value.js";
import { getAgent } from "../db/agent-schema.js";
import { journalRows, journalSyncs, journalAccount } from "../hyperliquid/journal-documents.js";
import { orderDocuments } from "../hyperliquid/orders/order-store.js";
import { memoryDocuments } from "./documents.js";
import { Type } from "typebox";
import type { SharedDatabase } from "../db/shared-database.js";
import { AgentError } from "../agents/agent-input.js";
import { attributeFills } from "./decision-audit.js";
import { fields, integer } from "./validation.js";
import { timestamp } from "./memory-contracts.js";
import { DecisionPayloadSchema, Ref } from "./tool-schemas.js";
import { OrderViewSchema } from "../hyperliquid/orders/order-contracts.js";

const time = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const object = { additionalProperties: false } as const;
export const ExecutionAuditInputSchema = Type.Object({
  start: time, end: time,
  section: Type.Union([Type.Literal("fills"), Type.Literal("requests"), Type.Literal("decisions")]),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  before: Type.Optional(Type.Object({ time, id: Type.String({ minLength: 1, maxLength: 128 }) }, object)),
}, object);
const nullableText = Type.Union([Type.String(), Type.Null()]);
const origin = Type.Union([Type.Object({ producerSubagentId: Type.String(), sourceRunId: nullableText, conversationId: time, toolTaskId: time }), Type.Null()]);
const record = Type.Record(Type.String(), Type.Unknown());
const auditFill = Type.Object({ fillId: Type.String(), time, exchangeOid: nullableText, requestId: nullableText, decisionRef: Type.Union([Ref, Type.Null()]), origin, symbol: nullableText, fill: Type.Union([record, Type.Null()]), fee: nullableText, pnl: nullableText });
const auditRequest = Type.Object({ requestId: Type.String(), kind: Type.String(), createdAt: time, input: record, origin,
  actions: Type.Array(Type.Object({ ordinal: time, state: Type.String(), updatedAt: time }), { maxItems: 100 }), orders: Type.Array(OrderViewSchema, { maxItems: 100 }), detailsTruncated: Type.Boolean() });
const auditDecision = Type.Object({ ref: Ref, instrument: nullableText, summary: Type.String(), producerSubagentId: nullableText, sourceRunId: nullableText, createdAt: time, payload: DecisionPayloadSchema, linkedRequests: Type.Array(Type.Object({ requestId: Type.String() }), { maxItems: 50 }), linksTruncated: Type.Boolean() });
export const ExecutionAuditResultSchema = Type.Object({ start: time, end: time, section: Type.String(), next: Type.Union([Type.Object({ time, id: Type.String() }), Type.Null()]), coverage: Type.String(),
  sync: Type.Array(Type.Object({ stream: Type.String(), cursor: time, updatedAt: Type.Union([time, Type.Null()]), error: nullableText })),
  projection: Type.Union([Type.Object({ revision: time, projectedRevision: time, historyLimited: Type.Integer({ minimum: 0, maximum: 1 }) }), Type.Null()]),
  items: Type.Array(Type.Union([auditFill, auditRequest, auditDecision]), { maxItems: 50 }) });
const coverage = "Read-only local evidence, not an assessment. Keep section/start/end unchanged while paging. Requests use creation time; fills use exchange time; decisions use publication time. Links may cross the window. Request outcomes are current local projections, not frozen as-of-window state. decision_ref is optional model-authored rationale, not verified approval. No linked request does not prove no action. External/unmatched fills and missing provenance remain unknown. Shared account positions are not independent worker portfolios. Failures before request persistence require run inspection.";
interface PageRow { id: string; time: number; data: string }

/** Deterministic joins only: the reviewing model interprets the evidence. */
export async function executionAudit(db: SharedDatabase, agentId: string, value: unknown) {
  const input = fields(value, ["start", "end", "section", "limit", "before"]);
  const start = timestamp(input.start), end = timestamp(input.end);
  if (end <= start || end - start > 90 * 86400_000) throw new AgentError("Use a positive audit window of at most 90 days");
  const section = input.section;
  if (section !== "fills" && section !== "requests" && section !== "decisions") throw new AgentError("Select fills, requests, or decisions");
  const limit = input.limit === undefined ? 10 : integer(input.limit, 1, 50, "audit page size");
  const before = input.before === undefined ? null : fields(input.before, ["time", "id"]);
  const beforeTime = before ? timestamp(before.time) : end;
  if (before && (typeof before.id !== "string" || !before.id || before.id.length > 128)) throw new AgentError("Invalid audit cursor");
  const beforeId = before ? String(before.id) : "";
  return db.documents(async (tx) => {
    const agent = await getAgent(tx,agentId);
    if (!agent) throw new AgentError("Agent not found",404);
    const account = agent.tradingAccountAddress?.toLowerCase();
    if (!account) throw new AgentError("Agent has no trading account",409);
    const requests = (await orderDocuments(tx)).filter(doc => doc.request?.agentId === agentId && doc.request.account === account);
    const memories = (await tx.doc(memoryDocuments,agentId,null)).publications;
    const inWindow = (row: {time: number; id: string}) => row.time >= start && row.time < end && (row.time < beforeTime || row.time === beforeTime && row.id < beforeId);
    const rows: PageRow[] = section === "fills" ? (await journalRows(tx,account,row => row.kind === "fill" && row.active && inWindow(row),{descending: true,limit: limit+1})).rows : (section === "requests" ? requests.map(doc => ({id: doc.request!.id,time: doc.request!.createdAt,data: doc.request!.input})) : memories.filter(row => row.kind === "decision").map(row => ({id: String(row.number),time: row.created_at,data: row.payload}))).filter(inWindow).sort((a,b) => b.time-a.time || b.id.localeCompare(a.id)).slice(0,limit+1);
    const page = rows.slice(0, limit), tail = page.at(-1);
    const items: object[] = [];
    for (const row of page) {
      if (section === "fills") {
        const event = JSON.parse(row.data) as { symbol?: string; fee?: string | null; pnl?: string | null; fill?: unknown; raw?: { oid?: number; cloid?: string } };
        const [attribution] = await attributeFills(tx, agentId, account, [{ id: row.id, time: row.time, oid: event.raw?.oid === undefined ? null : String(event.raw.oid), cloid: event.raw?.cloid ?? null }]);
        items.push({ ...attribution, symbol: event.symbol ?? null, fill: event.fill ?? null, fee: event.fee ?? null, pnl: event.pnl ?? null });
      } else if (section === "requests") {
        const doc = requests.find(doc => doc.request!.id === row.id)!;
        items.push({requestId: doc.request!.requestKey,kind: doc.request!.kind,createdAt: row.time,input: JSON.parse(row.data) as object,origin: doc.provenance ? {producerSubagentId: doc.provenance.producerSubagentId,sourceRunId: doc.provenance.sourceRunId,conversationId: doc.provenance.conversationId,toolTaskId: doc.provenance.toolTaskId} : null,actions: doc.actions.slice(0,100).map(({ordinal,state,updatedAt}) => ({ordinal,state,updatedAt})),orders: doc.items.slice(0,100).map(item => JSON.parse(item.view) as object),detailsTruncated: doc.actions.length > 100 || doc.items.length > 100});
      } else {
        const decision = memories.find(item => item.number === Number(row.id))!;
        const linked = requests.filter(doc => (JSON.parse(doc.request!.input) as {decision_ref?: string}).decision_ref === `m${row.id}`).sort((a,b) => b.request!.createdAt-a.request!.createdAt || b.request!.id.localeCompare(a.request!.id)).slice(0,51).map(doc => ({requestId: doc.request!.requestKey}));
        items.push({instrument: decision.instrument,summary: decision.summary,producerSubagentId: decision.producer_subagent_id,sourceRunId: decision.source_run_id,ref: `m${row.id}`,createdAt: row.time,payload: JSON.parse(row.data) as object,linkedRequests: linked.slice(0,50),linksTruncated: linked.length > 50});
      }
    }
    const sync = (await journalSyncs(tx,account)).map(({updated_at,...row}) => ({...row,updatedAt: updated_at}));
    const state = await journalAccount(tx,account), projection = {revision: state.revision,projectedRevision: state.projected_revision,historyLimited: state.history_limited};
    return copyDocumentValue({ start, end, section, next: rows.length > limit && tail ? { time: tail.time, id: tail.id } : null, coverage, sync, projection: projection ?? null, items });
  });
}
