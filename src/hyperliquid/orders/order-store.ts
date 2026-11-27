import { copyDocumentValue } from "../../db/document-value.js";
import { defineDoc, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { assertAgentExecutable } from "../../agents/agent-enablement.js";
import type { OrderRequest, OrderAction, OrderItem, OrderEvent } from "../../db/order-schema.js";
import type { OrderRequestProvenance } from "../../db/order-provenance-schema.js";
import type { SharedDatabase } from "../../db/shared-database.js";
import { HyperliquidError } from "../errors.js";
import type { OrderView } from "./order-contracts.js";
import { HostPolicyError, type HostPreflight } from "./order-preflight.js";
import { observeHostRisk } from "./risk-settings.js";
import { RiskSettingsDocument } from "../../db/risk-schema.js";
import type { NotificationService } from "../../notifications/notification-service.js";
import type { ExchangeClient } from "@nktkas/hyperliquid";
import { canonical } from "../../canonical.js";
import { assertActiveActor, type MemoryActor } from "../../memory/operations.js";
export { canonical } from "../../canonical.js";
export type WireOrder = Parameters<ExchangeClient["order"]>[0]["orders"][number];
export type PreparedPayload =
  | { kind: "submit"; orders: WireOrder[]; grouping: "na" | "normalTpsl"; builder?: { b: `0x${string}`; f: number } }
  | { kind: "cancel"; cancels: { a: number; o: number }[] };
export type PreparedAction = { payload: PreparedPayload; items: OrderView[] };
export type RequestRow = OrderRequest;
export type ActionRow = OrderAction;
export type ItemRow = OrderItem;
export type OrderRecord = { request: OrderRequest | null; actions: OrderAction[]; items: OrderItem[]; events: OrderEvent[]; provenance: OrderRequestProvenance | null };
export const OrderIndex = defineDoc<{ requests: OrderRequest[]; actionRequests: Record<string, string>; itemRequests: Record<string, string>; cloids: Record<string, string>; accountRequests: Record<string, string[]>; uncertain: Record<string, string[]>; activeRequests: string[] }>({
  kind: "hv.orders.index", version: 1, scope: "session", initial: () => ({ requests: [], actionRequests: {}, itemRequests: {}, cloids: {}, accountRequests: {}, uncertain: {}, activeRequests: [] }), checkpointWhen: () => true,
});
export const OrderDocument = defineDocFamily<OrderRecord, null>({
  kind: "hv.orders.request", version: 1, family: true, scope: "session", initial: () => ({ request: null, actions: [], items: [], events: [], provenance: null }), checkpointWhen: () => true,
});
export const requestDocument = (tx: Tx, id: string) => tx.doc(OrderDocument, id, null);
export async function orderDocuments(tx: Tx, account?: string) { const index = await tx.doc(OrderIndex); const ids = account === undefined ? index.requests.map((r) => r.id) : index.accountRequests[account] ?? []; return Promise.all(ids.map((id) => requestDocument(tx, id))); }
function event(doc: OrderRecord, itemId: string, source: string, data: unknown) {
  doc.events.push({ id: (doc.events.at(-1)?.id ?? 0) + 1, itemId, source, time: Date.now(), data: JSON.stringify(data) });
}
export function active(view: OrderView): boolean { return view.commandStatus === "unknown" || ["open", "waitingForFill", "waitingForTrigger", "triggered"].includes(view.orderStatus); }
export class OrderStore {
  notifications?: Pick<NotificationService, "orderOutcomeTx" | "changed">;
  constructor(private readonly database: SharedDatabase) {}
  private documents<T>(change: (tx: Tx) => Promise<T>) { return this.database.documents(async (tx) => copyDocumentValue(await change(tx))); }
  request(agentId: string, key: string) { return this.documents(async (tx) => (await tx.doc(OrderIndex)).requests.find((r) => r.agentId === agentId && r.requestKey === key)); }
  actions(id: string) { return this.documents(async (tx) => [...(await requestDocument(tx, id)).actions].sort((a,b) => a.ordinal-b.ordinal)); }
  items(actionId: string) { return this.documents(async (tx) => {
    const id = (await tx.doc(OrderIndex)).actionRequests[actionId];
    return id ? (await requestDocument(tx, id)).items.filter((i) => i.actionId === actionId).sort((a,b) => a.ordinal-b.ordinal) : [];
  }); }
  allItems(requestId: string) { return this.documents(async (tx) => [...(await requestDocument(tx, requestId)).items]); }
  async prepare(agentId: string, account: string, key: string, kind: string, input: unknown, actions: PreparedAction[], origin?: MemoryActor, validation?: HostPreflight) {
    return this.documents(async (tx) => {
      const index = await tx.doc(OrderIndex);
      const existing = index.requests.find((r) => r.agentId === agentId && r.requestKey === key);
      if (existing) { this.matches(existing, account, kind, input); return existing; }
      const now = Date.now();
      const row: RequestRow = { id: randomUUID(), agentId, account, requestKey: key, kind, input: canonical(input), createdAt: now };
      const doc = await requestDocument(tx, row.id); doc.request = row; index.requests.push(row); index.accountRequests[account] ??= []; index.accountRequests[account].push(row.id);
      if (origin) {
        if (origin.agentId !== agentId || !origin.subagentId || origin.conversationId === null || origin.toolTaskId === null) throw new HyperliquidError("Invalid execution provenance", 403);
        await assertActiveActor(tx, origin);
        doc.provenance = { requestId: row.id, agentId, producerSubagentId: origin.subagentId, sourceRunId: origin.runId, conversationId: origin.conversationId, toolTaskId: origin.toolTaskId };
      }
      for (const [ordinal, action] of actions.entries()) {
        const actionId = randomUUID(); index.actionRequests[actionId] = row.id;
        doc.actions.push({ id: actionId, requestId: row.id, ordinal, payload: JSON.stringify(action.payload), state: "prepared", nonce: null, expiresAt: now + 60_000, updatedAt: now });
        for (const [i, view] of action.items.entries()) {
          if (index.itemRequests[view.id]) throw new HyperliquidError("Duplicate order item identity", 409);
          if (view.cloid && index.cloids[view.cloid]) throw new HyperliquidError("Duplicate order CLOID", 409);
          index.itemRequests[view.id] = row.id; if (view.cloid) index.cloids[view.cloid] = view.id;
          doc.items.push({ id: view.id, actionId, ordinal: i, symbol: view.symbol, cloid: view.cloid, oid: view.exchangeOid, active: 0, view: JSON.stringify(view), updatedAt: now });
          event(doc, view.id, "intent", view);
          if (kind === "submit" && validation) event(doc, view.id, "host_validation", validation);
        }
      }
      return row;
    });
  }
  async validation(actionId: string, report: HostPreflight) {
    await this.documents(async (tx) => {
      const id = (await tx.doc(OrderIndex)).actionRequests[actionId]; if (!id) return;
      const doc = await requestDocument(tx, id);
      if (doc.request?.kind !== "submit" || doc.actions.find((a) => a.id === actionId)?.state !== "prepared") return;
      for (const item of doc.items.filter((i) => i.actionId === actionId)) event(doc, item.id, "host_validation", report);
    });
  }
  matches(row: RequestRow, account: string, kind: string, input: unknown) {
    if (row.account !== account || row.kind !== kind || row.input !== canonical(input)) throw new HyperliquidError("This request_id was already used with different arguments or an account assignment.", 409);
  }
  async begin(action: ActionRow, modelAgentId?: string, validation?: HostPreflight): Promise<boolean> {
    return this.documents(async (tx) => {
      if (modelAgentId) await assertAgentExecutable(tx, modelAgentId);
      if (modelAgentId && validation?.orders.some((o) => !o.reduceOnly)) {
        const current = await observeHostRisk(modelAgentId, async () => (await tx.doc(RiskSettingsDocument, modelAgentId, null)).value ?? undefined);
        if (!current.policyRevision || current.policyRevision !== validation.policyRevision) throw new HostPolicyError({ ...validation, status: "unknown", observedAt: Date.now(), checks: [...validation.checks, { code: "policy_changed_before_send", status: "unknown", orderIndexes: validation.orders.filter((o) => !o.reduceOnly).map((o) => o.orderIndex), message: `Host risk policy changed before submission intent. Latest revision: ${current.policyRevision ?? "unavailable"}. Revalidate this request before sending.` }] });
      }
      const doc = await requestDocument(tx, action.requestId), stored = doc.actions.find((a) => a.id === action.id);
      if (!stored || stored.state !== "prepared") return false;
      const now = Date.now(); stored.state = "submitting"; stored.updatedAt = now;
      const index = await tx.doc(OrderIndex), account = doc.request!.account;
      index.uncertain[account] ??= []; index.uncertain[account].push(action.id);
      if (!index.activeRequests.includes(action.requestId)) index.activeRequests.push(action.requestId);
      for (const item of doc.items.filter((i) => i.actionId === action.id)) {
        const view: OrderView = { ...JSON.parse(item.view) as OrderView, commandStatus: "unknown", orderStatus: "unknown", updatedAt: now, error: "Submission started; venue outcome not yet committed." };
        Object.assign(item, { active: 1, view: JSON.stringify(view), updatedAt: now }); event(doc, item.id, "submission_intent", view);
      }
      return true;
    });
  }
  hasUncertain(account: string) { return this.documents(async (tx) => Boolean((await tx.doc(OrderIndex)).uncertain[account]?.length)); }
  async outcome(actionId: string, state: string, views: OrderView[], source: string) {
    const agentId = await this.documents(async (tx) => {
      const id = (await tx.doc(OrderIndex)).actionRequests[actionId]; if (!id) throw new Error("Order action not found");
      const doc = await requestDocument(tx, id), action = doc.actions.find((a) => a.id === actionId)!;
      action.state = state; action.updatedAt = Date.now();
      const index = await tx.doc(OrderIndex), account = doc.request!.account;
      index.uncertain[account] = (index.uncertain[account] ?? []).filter((id) => id !== actionId);
      if (["unknown", "submitting"].includes(state)) index.uncertain[account].push(actionId);
      for (const view of views) {
        const item = doc.items.find((i) => i.id === view.id);
        if (!item || item.actionId !== actionId) throw new Error("Order item identity changed");
        const old = JSON.parse(item.view) as OrderView;
        Object.assign(item, { oid: view.exchangeOid, view: JSON.stringify(view), active: active(view) ? 1 : 0, updatedAt: view.updatedAt });
        const comparable = (v: OrderView) => ({ ...v, updatedAt: 0, source: "", venueTimestamp: null });
        if (canonical(comparable(old)) !== canonical(comparable(view))) event(doc, view.id, source, view);
      }
      index.activeRequests = index.activeRequests.filter((requestId) => requestId !== id);
      if (doc.items.some((item) => item.active === 1)) index.activeRequests.push(id);
      return this.notifications?.orderOutcomeTx(tx, actionId);
    });
    if (agentId) this.notifications?.changed(agentId);
  }
  nonce(signer: string, actionId?: string) { return this.documents(async (tx) => {
    const doc = await tx.doc(ExchangeNonce, signer.toLowerCase(), null); const nonce = Math.max(Date.now(), doc.nonce + 1); doc.nonce = nonce;
    if (actionId) { const id = (await tx.doc(OrderIndex)).actionRequests[actionId]; if (id) { const action = (await requestDocument(tx, id)).actions.find((a) => a.id === actionId); if (action) action.nonce = nonce; } }
    return nonce;
  }); }
  async recover() {
    const actions = await this.documents(async (tx) => (await orderDocuments(tx)).flatMap((d) => d.actions.filter((a) => a.state === "submitting")));
    for (const action of actions) await this.outcome(action.id, "unknown", (await this.items(action.id)).map(({view}) => ({ ...JSON.parse(view) as OrderView, commandStatus: "unknown", orderStatus: "unknown", source: "restart", updatedAt: Date.now(), error: "Process stopped during submission. Reconciliation required; do not resubmit." })), "restart");
  }
  pendingRequests(limit = 20) { return this.documents(async (tx) => {
    const index = await tx.doc(OrderIndex);
    const docs = await Promise.all(index.activeRequests.map((id) => requestDocument(tx, id)));
    const rows = docs.flatMap((d) => d.request ? d.items.filter((i) => i.active === 1).map((i) => ({ request: d.request!, time: i.updatedAt })) : []).sort((a,b) => a.time-b.time).slice(0,limit);
    return [...new Map(rows.map((r) => [r.request.id, r.request])).values()];
  }); }
  local(agentId: string, account: string) { return this.documents(async (tx) => {
    const requests = (await tx.doc(OrderIndex)).requests.filter((r) => r.agentId === agentId && r.account === account && ["submit", "close_position"].includes(r.kind)).sort((a,b) => b.createdAt-a.createdAt).slice(0,500);
    return (await Promise.all(requests.map((r) => requestDocument(tx,r.id)))).flatMap((d) => d.items);
  }); }
  find(agentId: string, account: string, id: string) { return this.documents(async (tx) => {
    const docs = (await orderDocuments(tx)).filter((d) => d.request?.agentId === agentId && d.request.account === account).sort((a,b) => b.request!.createdAt-a.request!.createdAt);
    for (const doc of docs) { const item = doc.items.find((i) => i.id === id || i.cloid === id || i.oid === id); if (item) return { item, request: doc.request! }; }
    return undefined;
  }); }
  events(id: string) { return this.documents(async (tx) => { const requestId = (await tx.doc(OrderIndex)).itemRequests[id]; return requestId ? (await requestDocument(tx, requestId)).events.filter((e) => e.itemId === id).reverse().slice(0,100).map(({id,source,time,data}) => ({id,source,time,data})) : []; }); }
}
export const ExchangeNonce = defineDocFamily<{ nonce: number }, null>({ kind: "hv.orders.nonce", version: 1, family: true, scope: "session", initial: () => ({ nonce: 0 }), checkpointWhen: () => true });

/** Application Agent deletion cascades order records and policy, never signer nonces. */
export async function deleteAgentOrders(tx: Tx, agentId: string): Promise<void> {
  const index = await tx.doc(OrderIndex);
  const removed = index.requests.filter((r) => r.agentId === agentId);
  for (const request of removed) {
    const doc = await requestDocument(tx, request.id);
    const actionIds = new Set(doc.actions.map((a) => a.id));
    for (const action of doc.actions) delete index.actionRequests[action.id];
    for (const item of doc.items) {
      delete index.itemRequests[item.id];
      if (item.cloid) delete index.cloids[item.cloid];
    }
    index.accountRequests[request.account] = (index.accountRequests[request.account] ?? []).filter((id) => id !== request.id);
    index.uncertain[request.account] = (index.uncertain[request.account] ?? []).filter((id) => !actionIds.has(id));
    await tx.retireDoc(OrderDocument, request.id);
  }
  const removedIds = new Set(removed.map((r) => r.id));
  index.activeRequests = index.activeRequests.filter((id) => !removedIds.has(id));
  index.requests = index.requests.filter((r) => r.agentId !== agentId);
  await tx.retireDoc(RiskSettingsDocument, agentId);
}
