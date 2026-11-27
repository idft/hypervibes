import { randomUUID } from "node:crypto";
import { copyDocumentValue } from "../db/document-value.js";
import type { Tx } from "@earendil-works/pi-durable";
import { getAgent, listAgents } from "../db/agent-schema.js";
import { getTelegramGateway } from "../gateway/gateway-store.js";
import { readSubagentDefinitions } from "../agents/subagent-documents.js";
import { orderDocuments, OrderIndex, requestDocument } from "../hyperliquid/orders/order-store.js";
import { NotificationDocument, NotificationSettingsDocument, NotificationOperationDocument, NotificationIndex, type NotificationEntry } from "../db/notification-schema.js";
import type { FastifyBaseLogger } from "fastify";
import type { SharedDatabase } from "../db/shared-database.js";
import { AgentError } from "../agents/agent-input.js";
import type { ExecutionContextService } from "../agents/execution-context.js";
import { assertActiveActor, requestHash, type MemoryActor } from "../memory/operations.js";
import type { JournalEvent } from "../hyperliquid/journal-model.js";
import type { OrderView } from "../hyperliquid/orders/order-contracts.js";
import { chunkText } from "../gateway/handlers.js";
import type { NotificationCategory, NotificationInput, NotificationPage, NotificationRecord, NotificationResult, NotificationSettings } from "./contracts.js";
import { NotificationDeliveryError, type NotificationSender } from "./delivery.js";

type SettingsRow = NotificationSettings & { enabledSince: number; fillsSince: number };
const eventIndexKey = (agentId: string, key: string) => JSON.stringify([agentId, key]);
async function notificationRows(tx: Tx, ids: readonly string[]): Promise<NotificationEntry[]> {
  const rows: NotificationEntry[] = [];
  for (const id of ids) {
    const row = (await tx.doc(NotificationDocument, id, null)).value;
    if (row) rows.push(row);
  }
  return rows;
}
async function removePending(tx: Tx, id: string): Promise<void> {
  const index = await tx.doc(NotificationIndex);
  const position = index.pendingIds.indexOf(id);
  if (position !== -1) index.pendingIds.splice(position, 1);
}
async function eventNotification(tx: Tx, agentId: string, key: string) {
  const id = (await tx.doc(NotificationIndex)).byEvent[eventIndexKey(agentId, key)];
  return id ? (await tx.doc(NotificationDocument, id, null)).value : null;
}
async function operationDocument(tx: Tx, agentId: string, key: string) {
  const id = eventIndexKey(agentId, key), index = await tx.doc(NotificationIndex);
  if (!index.operationKeys.includes(id)) index.operationKeys.push(id);
  return tx.doc(NotificationOperationDocument, id, null);
}
/** Delete credentials, receipts and inbox data in the agent deletion transaction. */
export async function deleteAgentNotifications(tx: Tx, agentId: string): Promise<void> {
  const index = await tx.doc(NotificationIndex);
  for (const id of [...(index.agentIds[agentId] ?? [])]) {
    const doc = await tx.doc(NotificationDocument, id, null);
    if (doc.value?.agentId === agentId) {
      delete index.byEvent[eventIndexKey(agentId, doc.value.eventKey)]; doc.value = null;
      index.ids.splice(index.ids.indexOf(id), 1);
      await removePending(tx, id);
    }
  }
  delete index.agentIds[agentId];
  for (const key of [...index.operationKeys]) {
    if ((JSON.parse(key) as string[])[0] !== agentId) continue;
    const doc = await tx.doc(NotificationOperationDocument, key, null); doc.result = null; doc.requestHash = "";
    index.operationKeys.splice(index.operationKeys.indexOf(key), 1);
  }
  const settings = await tx.doc(NotificationSettingsDocument, agentId, null);
  Object.assign(settings, { initialized: false, enabled: true, submissions: true, fills: true, enabledSince: 0, fillsSince: 0 });
}
function publicRecord(row: NotificationEntry): NotificationRecord {
  const { id, agentId, category, title, body, severity, source, subagentId, runId, conversationId, orderRequestId, createdAt, delivery, attempts, sentAt, error } = row;
  return { id, agentId, category, title, body, severity, source, subagentId, runId, conversationId, orderRequestId, createdAt, delivery, attempts, sentAt, error };
}
export interface NotificationProvenance { source: string; subagentId?: string | null; runId?: string | null; conversationId?: number | null; orderRequestId?: string | null }


function input(value: NotificationInput): Required<NotificationInput> {
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > 200) throw new AgentError("Notification title must contain 1–200 characters.");
  if (typeof value.body !== "string" || !value.body.trim() || value.body.length > 12000) throw new AgentError("Notification body must contain 1–12000 characters.");
  const severity = value.severity ?? "info";
  if (!["info", "warning", "error"].includes(severity)) throw new AgentError("Invalid notification severity.");
  return { title: value.title.trim(), body: value.body.trim(), severity };
}

/** Application-owned inbox and durable Telegram outbox. Never performs network I/O in a document transaction. */
export class NotificationService {
  private sender?: NotificationSender;
  private stopping = false;
  private started = false;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private closing?: Promise<void>;
  private readonly shutdown = new AbortController();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly chatNext = new Map<string, number>();
  constructor(private readonly db: SharedDatabase, private readonly origin: string, private readonly logger?: FastifyBaseLogger, private readonly clock = Date.now) {}
  installSender(sender: NotificationSender) { this.sender = sender; }
  private async settingsTx(tx: Tx, agentId: string): Promise<SettingsRow> {
    const agent = await getAgent(tx, agentId);
    if (!agent) throw new AgentError("Agent not found", 404);
    const row = await tx.doc(NotificationSettingsDocument, agentId, null);
    if (!row.initialized) { row.enabledSince = agent.createdAt; row.fillsSince = agent.createdAt; row.initialized = true; }
    return row;
  }
  async getSettings(agentId: string): Promise<NotificationSettings> {
    return this.db.documents(async (tx) => {
      const row = await this.settingsTx(tx, agentId);
      return { enabled: row.enabled, submissions: row.submissions, fills: row.fills };
    });
  }
  async saveSettings(agentId: string, value: unknown): Promise<NotificationSettings> {
    if (!value || typeof value !== "object") throw new AgentError("Invalid notification settings.");
    const settings = value as NotificationSettings;
    if ([settings.enabled, settings.submissions, settings.fills].some((v) => typeof v !== "boolean")) throw new AgentError("Invalid notification settings.");
    await this.db.documents(async (tx) => this.saveSettingsTx(tx, agentId, settings, await this.settingsTx(tx, agentId)));
    this.changed(agentId);
    return { enabled: settings.enabled, submissions: settings.submissions, fills: settings.fills };
  }
  private async saveSettingsTx(tx: Tx, agentId: string, settings: NotificationSettings, previous: SettingsRow) {
    const now = this.clock();
    const row = await tx.doc(NotificationSettingsDocument, agentId, null);
    Object.assign(row, settings, {
      enabledSince: settings.enabled && !previous.enabled ? now : previous.enabledSince,
      fillsSince: settings.fills && !previous.fills ? now : previous.fillsSince,
    });
    const index = await tx.doc(NotificationIndex);
    const owned = new Set(index.agentIds[agentId] ?? []);
    for (const item of await notificationRows(tx, index.pendingIds.filter((id) => owned.has(id)))) {
      if (item.agentId === agentId && item.delivery === "pending" && (!settings.enabled || (item.category === "submission" && !settings.submissions) || (item.category === "fill" && !settings.fills))) {
        item.delivery = "suppressed"; item.error = "Notifications disabled before delivery";
        await removePending(tx, item.id);
      }
    }
  }
  /** Atomic partial edit. Tool identity cannot select another Agent or change credentials. */
  async patchFromTool(actor: MemoryActor, patch: Partial<NotificationSettings>, execution: Pick<ExecutionContextService, "authorize">): Promise<{ before: NotificationSettings; after: NotificationSettings }> {
    if (actor.runId !== null || actor.subagentId !== `main:${actor.agentId}` || actor.conversationId === null || actor.toolTaskId === null) throw new AgentError("Only the orchestrator can change notification settings", 403);
    if (Object.entries(patch).some(([key, value]) => !["enabled", "submissions", "fills"].includes(key) || typeof value !== "boolean")) throw new AgentError("Invalid notification settings.");
    const result = await this.db.documents(async (tx) => {
      await assertActiveActor(tx, actor);
      await execution.authorize(tx, actor, "update_agent_configuration");
      const previous = await this.settingsTx(tx, actor.agentId);
      const before = { enabled: Boolean(previous.enabled), submissions: Boolean(previous.submissions), fills: Boolean(previous.fills) };
      const after = { ...before, ...patch };
      await this.saveSettingsTx(tx, actor.agentId, after, previous);
      return { before, after };
    });
    this.changed(actor.agentId);
    return result;
  }
  private async queueTx(tx: Tx, agentId: string, eventKey: string, category: NotificationCategory, value: NotificationInput, provenance: NotificationProvenance): Promise<NotificationResult> {
    const existing = await eventNotification(tx, agentId, eventKey);
    if (existing) return { status: "queued", id: existing.id };
    const skipped = (await tx.doc(NotificationOperationDocument, eventIndexKey(agentId, `skipped:${eventKey}`), null)).result;
    if (skipped) return { status: "disabled" };
    const settings = await this.settingsTx(tx, agentId);
    if (!settings.enabled || (category === "submission" && !settings.submissions) || (category === "fill" && !settings.fills)) {
      (await operationDocument(tx, agentId, `skipped:${eventKey}`)).result = { status: "disabled" };
      return { status: "disabled" };
    }
    const agent = await getAgent(tx, agentId);
    if (!agent || ["stopping", "stopped"].includes(agent.state)) return { status: "disabled" };
    const id = await this.persistTx(tx, agentId, eventKey, category, value, provenance, true);
    return { status: "queued", id };
  }
  private async persistTx(tx: Tx, agentId: string, eventKey: string, category: NotificationCategory, value: NotificationInput, provenance: NotificationProvenance, deliver: boolean): Promise<string> {
    const message = input(value), now = this.clock(), id = randomUUID();
    const gateway = deliver ? await getTelegramGateway(tx, agentId) : undefined;
    const connected = gateway?.chatId !== null && gateway?.chatId !== undefined;
    (await tx.doc(NotificationDocument, id, null)).value = {
      id, agentId, eventKey, category, ...message, source: provenance.source,
      subagentId: provenance.subagentId ?? null, runId: provenance.runId ?? null,
      conversationId: provenance.conversationId ?? null, orderRequestId: provenance.orderRequestId ?? null,
      createdAt: now, delivery: connected ? "pending" : "web_only", chatId: gateway?.chatId ?? null,
      botTokenHash: connected ? gateway!.botTokenHash : null, nextAttemptAt: now, attempts: 0, sentAt: null, error: null, messageIds: [],
    };
    const index = await tx.doc(NotificationIndex);
    index.ids.push(id); index.byEvent[eventIndexKey(agentId, eventKey)] = id;
    if (!index.agentIds[agentId]) index.agentIds[agentId] = [];
    index.agentIds[agentId]!.push(id);
    if (connected) index.pendingIds.push(id);
    return id;
  }
  /** Always records a system event. The caller must call changed(agentId) after the transaction commits. */
  async systemWarningTx(tx: Tx, agentId: string, eventKey: string, value: NotificationInput, provenance: NotificationProvenance): Promise<{ id: string; created: boolean }> {
    input(value);
    if (!eventKey.trim() || eventKey.length > 200) throw new AgentError("Invalid notification event key.");
    const key = `system:${eventKey}`;
    const existing = await eventNotification(tx, agentId, key);
    if (existing) return { id: existing.id, created: false };
    const settings = await this.settingsTx(tx, agentId);
    const agent = await getAgent(tx, agentId);
    const deliver = Boolean(settings.enabled) && !!agent && !["stopping", "stopped"].includes(agent.state);
    const id = await this.persistTx(tx, agentId, key, "message", value, provenance, deliver);
    return { id, created: true };
  }
  /** Trusted backend entry point. The key identifies one logical application event. */
  async send(agentId: string, eventKey: string, value: NotificationInput): Promise<NotificationResult> {
    input(value);
    if (!eventKey.trim() || eventKey.length > 200) throw new AgentError("Invalid notification event key.");
    const result = await this.db.documents((tx) => this.queueTx(tx, agentId, `backend:${eventKey}`, "message", value, { source: "Backend" }));
    this.changed(agentId);
    return result;
  }
  async sendFromTool(actor: MemoryActor, value: NotificationInput, execution: Pick<ExecutionContextService, "authorize">): Promise<NotificationResult> {
    const message = input(value), key = `tool:${actor.toolTaskId}`, hash = requestHash(actor, "send_notification", message);
    const result = await this.db.documents(async (tx) => {
      const receipt = await operationDocument(tx, actor.agentId, key);
      if (receipt.result) {
        if (receipt.requestHash !== hash) throw new AgentError("Notification operation reused with different arguments or actor", 409);
        return copyDocumentValue(receipt.result);
      }
      if (actor.toolTaskId === null || actor.conversationId === null || !actor.subagentId) throw new AgentError("Unverified notification producer", 403);
      await assertActiveActor(tx, actor);
      await execution.authorize(tx, actor, "send_notification");
      const worker = (await readSubagentDefinitions(tx, actor.agentId)).find((row) => row.id === actor.subagentId);
      const result = await this.queueTx(tx, actor.agentId, key, "message", message, { source: worker?.name ?? "Agent", subagentId: actor.subagentId, runId: actor.runId, conversationId: actor.conversationId });
      receipt.requestHash = hash; receipt.result = result;
      return result;
    });
    this.changed(actor.agentId);
    return result;
  }
  /** Runs inside the order outcome transaction; one aggregate receipt per request, plus uncertainty resolution. */
  async orderOutcomeTx(tx: Tx, actionId: string) {
    const requestId = (await tx.doc(OrderIndex)).actionRequests[actionId];
    const document = requestId ? await requestDocument(tx, requestId) : undefined;
    const request = document?.request;
    if (!request || !["submit", "close_position"].includes(request.kind)) return;
    const actions = document!.actions;
    const existing = await eventNotification(tx, request.agentId, `order:${request.id}:submission`);
    if (actions.some((a) => a.state === "submitting")) return;
    // A crash can leave later legs prepared forever. Still warn immediately about
    // an uncertain attempted leg, without waiting for a model to replay the request.
    if (actions.some((a) => a.state === "prepared") && !actions.some((a) => a.state === "unknown") && !existing) return;
    const settings = await this.settingsTx(tx, request.agentId);
    if (request.createdAt < settings.enabledSince) return;
    const views = document!.items.slice().sort((a, b) => {
      const actionA = actions.find((row) => row.id === a.actionId)!;
      const actionB = actions.find((row) => row.id === b.actionId)!;
      return actionA.ordinal - actionB.ordinal || a.ordinal - b.ordinal;
    }).map((row) => JSON.parse(row.view) as OrderView);
    const unknown = views.some((v) => v.commandStatus === "unknown");
    if (existing && (existing.title !== "Order submission outcome unknown" || unknown)) return;
    if (existing && await eventNotification(tx, request.agentId, `order:${request.id}:resolved`)) return;
    const rejected = views.some((v) => v.commandStatus === "rejected" || v.commandStatus === "not_sent");
    const accepted = views.some((v) => ["accepted", "reconciled"].includes(v.commandStatus));
    const title = existing ? "Order submission outcome resolved" : unknown ? "Order submission outcome unknown" : rejected ? accepted ? "Order submission partially accepted" : "Order submission rejected / not sent" : "Orders submitted";
    const body = [`Request: ${request.requestKey}`, ...views.map((v) => `${v.symbol} ${v.side} ${v.kind}: ${v.size ?? "unknown"} @ ${v.triggerPrice ?? v.price ?? "market"} — ${v.commandStatus}${v.exchangeOid ? ` (order ${v.exchangeOid})` : ""}${v.error ? `; ${v.error}` : ""}`), unknown ? "Unknown is not failure. Reconcile this request; do not resubmit with a new ID." : "Submission acceptance is not proof of a fill. Fill notifications report actual executions."].join("\n");
    const provenance = document!.provenance;
    const result = await this.queueTx(tx, request.agentId, `order:${request.id}:${existing ? "resolved" : "submission"}`, "submission", { title, body: body.slice(0, 12000), severity: unknown || (rejected && accepted) ? "warning" : rejected ? "error" : "info" }, { source: "Order execution", subagentId: provenance?.producerSubagentId, runId: provenance?.sourceRunId, conversationId: provenance?.conversationId, orderRequestId: request.id });
    return result.status === "queued" ? request.agentId : undefined;
  }
  /** Called only for newly inserted exchange fills, atomically with journal evidence. */
  async fillsTx(tx: Tx, account: string, events: JournalEvent[]) {
    const changed = new Set<string>();
    if (!events.length) return [];
    let attribution: Map<string, Awaited<ReturnType<typeof orderDocuments>>[number]> | undefined;
    const localOrder = async (agentId: string, oid: string | null, cloid: string | null) => {
      if (!attribution) {
        attribution = new Map();
        for (const order of await orderDocuments(tx, account)) {
          if (!order.request) continue;
          for (const item of order.items) {
            for (const [kind, key] of [["oid", item.oid], ["cloid", item.cloid]]) {
              if (key !== null) {
                const identity = JSON.stringify([order.request.agentId, kind, key]);
                if (!attribution.has(identity)) attribution.set(identity, order);
              }
            }
          }
        }
      }
      return (oid === null ? undefined : attribution.get(JSON.stringify([agentId, "oid", oid]))) ??
        (cloid === null ? undefined : attribution.get(JSON.stringify([agentId, "cloid", cloid])));
    };
    const agents = (await listAgents(tx)).filter((row) => row.tradingAccountAddress === account && !["stopping", "stopped"].includes(row.state));
    for (const agent of agents) {
      const settings = await this.settingsTx(tx, agent.id);
      if (!settings.enabled || !settings.fills) continue;
      // Never announce old history imports. The persisted floor survives restarts and re-enabling.
      const fresh = events.filter((event) => event.time >= Math.max(settings.enabledSince, settings.fillsSince));
      const groups = new Map<string, JournalEvent[]>();
      for (const event of fresh) {
        const raw = event.raw as { oid?: unknown } | null;
        const key = typeof raw?.oid === "number" && Number.isSafeInteger(raw.oid) ? `${event.symbol}:${raw.oid}` : event.id;
        const group = groups.get(key) ?? []; group.push(event); groups.set(key, group);
      }
      for (const group of groups.values()) {
        group.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
        const event = group[0]!;
        const raw = event.raw as { oid?: unknown; cloid?: unknown; sz?: unknown; px?: unknown; side?: unknown; liquidation?: unknown } | null;
        const oid = typeof raw?.oid === "number" && Number.isSafeInteger(raw.oid) ? String(raw.oid) : null;
        const cloid = typeof raw?.cloid === "string" ? raw.cloid : null;
        const local = oid || cloid ? await localOrder(agent.id, oid, cloid) : undefined;
        const title = `${event.symbol ?? "Account"} order fill${raw?.liquidation ? " (liquidation)" : ""}`;
        const executions = group.slice(0, 30).map((entry) => {
          const data = entry.raw as { side?: unknown; sz?: unknown; px?: unknown } | null;
          const side = entry.fill?.side ?? data?.side, size = entry.fill?.size ?? data?.sz, price = entry.fill?.price ?? data?.px;
          return `${side === "B" || side === "buy" ? "Buy" : side === "A" || side === "sell" ? "Sell" : "Unknown side"} ${typeof size === "string" ? size : "unknown quantity"} ${entry.symbol ?? ""} @ ${typeof price === "string" ? price : "unknown price"}`;
        });
        const body = `${executions.join("\n")}${group.length > 30 ? `\n${group.length - 30} more executions; see account transaction history.` : ""}\n${group.length > 1 ? `${group.length} executions observed together\n` : ""}${oid ? `Order: ${oid}\n` : ""}Observed: ${new Date(event.time).toISOString()}\nOrigin: ${local ? "HyperVibes order" : "External or unknown (not linked to a HyperVibes order)"}\nThese are executed quantities, not proof that the entire order filled.`;
        const result = await this.queueTx(tx, agent.id, `fill:${event.id}`, "fill", { title: title.slice(0, 200), body: body.slice(0, 12000), severity: raw?.liquidation ? "warning" : "info" }, { source: local ? "Account fill · HyperVibes" : "Account fill · external/unknown", subagentId: local?.provenance?.producerSubagentId, runId: local?.provenance?.sourceRunId, orderRequestId: local?.request?.id });
        if (result.status === "queued") changed.add(agent.id);
      }
    }
    return [...changed];
  }
  async list(agentId: string, page = 1): Promise<NotificationPage> {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new AgentError("Invalid notification page.");
    return this.db.documents(async (tx) => {
      if (!await getAgent(tx, agentId)) return { items: [], page: 1, pages: 1, total: 0 };
      const rows = (await notificationRows(tx, (await tx.doc(NotificationIndex)).agentIds[agentId] ?? [])).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      const total = rows.length;
      const pages = Math.max(1, Math.ceil(total / 50)); page = Math.min(page, pages);
      const items = rows.slice((page - 1) * 50, page * 50).map(publicRecord);
      return { items, page, pages, total };
    });
  }
  async get(agentId: string, id: string): Promise<NotificationRecord> {
    return this.db.documents(async (tx) => {
      const row = (await tx.doc(NotificationDocument, id, null)).value;
      if (!row || row.agentId !== agentId || !await getAgent(tx, agentId)) throw new AgentError("Notification not found", 404);
      return publicRecord(row);
    });
  }
  /** Called after the owning transaction commits; delivery never waits on a model. */
  changed(agentId: string) {
    for (const listener of this.listeners.get(agentId) ?? []) listener();
    if (this.started && !this.stopping) this.schedule(0);
  }
  async watch(agentId: string, signal: AbortSignal, publish: (snapshot: { revision: number }) => void) {
    let revision = 0, dirty = true, wake: (() => void) | undefined;
    const changed = () => { dirty = true; wake?.(); };
    const listeners = this.listeners.get(agentId) ?? new Set<() => void>(); listeners.add(changed); this.listeners.set(agentId, listeners);
    signal.addEventListener("abort", changed);
    try {
      while (!signal.aborted) {
        if (dirty) { dirty = false; publish({ revision: revision++ }); }
        await new Promise<void>((resolve) => { wake = resolve; if (dirty || signal.aborted) resolve(); });
        wake = undefined;
      }
    } finally { listeners.delete(changed); if (!listeners.size) this.listeners.delete(agentId); signal.removeEventListener("abort", changed); }
  }
  start() { if (this.started || this.stopping) return; this.started = true; this.schedule(0); }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush().catch((error: unknown) => this.logger?.error(error, "Notification delivery pass failed")).finally(() => { if (!this.stopping) this.schedule(1000); }); }, ms);
    this.timer.unref();
  }
  /** Single-flight delivery pass, also used by isolated tests. */
  flush(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.running ??= this.deliver().finally(() => { this.running = undefined; });
  }
  private async deliver() {
    if (!this.sender) return;
    const rows = await this.db.documents(async (tx) => {
      const candidates = (await notificationRows(tx, (await tx.doc(NotificationIndex)).pendingIds)).filter((row) => row.delivery === "pending" && row.nextAttemptAt <= this.clock()).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const seen = new Set<string>();
      return candidates.filter((row) => { const key = `${row.botTokenHash}:${row.chatId}`; if (seen.has(key)) return false; seen.add(key); return true; }).slice(0, 50).map((row) => copyDocumentValue(row));
    });
    for (const row of rows) {
      if (this.stopping) return;
      const chatKey = `${row.botTokenHash}:${row.chatId}`;
      if ((this.chatNext.get(chatKey) ?? 0) > this.clock()) continue;
      const allowed = await this.db.documents(async (tx) => {
        const settings = await this.settingsTx(tx, row.agentId);
        const current = (await tx.doc(NotificationDocument, row.id, null)).value;
        if (!current || current.delivery !== "pending") return false;
        const destination = await getTelegramGateway(tx, row.agentId);
        const gateway = destination?.chatId === row.chatId && destination?.botTokenHash === row.botTokenHash;
        const agent = await getAgent(tx, row.agentId);
        if (!settings.enabled || (row.category === "submission" && !settings.submissions) || (row.category === "fill" && !settings.fills) || !gateway || !agent || ["stopping", "stopped"].includes(agent.state)) {
          current.delivery = "suppressed"; current.error = "Notifications disabled or Telegram destination changed";
          await removePending(tx, row.id);
          return false;
        }
        return true;
      });
      if (!allowed) { this.changed(row.agentId); continue; }
      const emoji = row.severity === "error" ? "❌" : row.severity === "warning" ? "⚠️" : "ℹ️";
      const chunks = chunkText(`${emoji} ${row.title}\n\n${row.body}\n\n${new URL(`/agents/${encodeURIComponent(row.agentId)}/notifications/${row.id}`, this.origin).href}`, 4000);
      const ids = [...row.messageIds];
      try {
        const messageId = await this.sender({ agentId: row.agentId, chatId: row.chatId!, botTokenHash: row.botTokenHash! }, chunks[ids.length]!, this.shutdown.signal);
        ids.push(messageId);
        await this.db.documents(async (tx) => {
          const current = (await tx.doc(NotificationDocument, row.id, null)).value;
          if (current) {
            current.messageIds = ids;
            if (ids.length === chunks.length) { current.delivery = "sent"; await removePending(tx, row.id); }
            current.sentAt = ids.length === chunks.length ? this.clock() : null; current.error = null; current.nextAttemptAt = this.clock() + 1100;
          }
        });
        this.chatNext.set(chatKey, this.clock() + 1100);
      } catch (error) {
        if (this.stopping) return; // Interrupted sends remain recoverable; Telegram has no idempotency key.
        const detail = error instanceof NotificationDeliveryError ? error : new NotificationDeliveryError("Telegram delivery failed; retrying");
        const attempts = row.attempts + 1;
        const delay = Math.max(detail.retryAfterMs ?? 0, Math.min(900000, 1000 * 2 ** attempts));
        await this.db.documents(async (tx) => {
          const current = (await tx.doc(NotificationDocument, row.id, null)).value;
          if (current?.delivery === "pending") {
            current.attempts = attempts; current.delivery = detail.suppressed ? "suppressed" : detail.permanent || attempts >= 8 ? "failed" : "pending";
            current.error = detail.message; current.nextAttemptAt = this.clock() + delay;
            if (current.delivery !== "pending") await removePending(tx, row.id);
          }
        });
        this.chatNext.set(chatKey, this.clock() + delay);
      }
      this.changed(row.agentId);
    }
  }
  close(): Promise<void> { return this.closing ??= (async () => { this.stopping = true; clearTimeout(this.timer); this.shutdown.abort(); await this.running; this.chatNext.clear(); })(); }
}
