import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.js";

import { SharedDatabase } from "../db/shared-database.js";

import { insertAgent, updateAgent, deleteAgent } from "../db/agent-schema.js";
import { putSubagentDefinition, readSubagentDefinitions } from "../agents/subagent-documents.js";
import { saveGatewayToken, bindGatewayChat, deleteGateway } from "../gateway/gateway-store.js";
import { NotificationDocument, NotificationSettingsDocument, NotificationIndex } from "../db/notification-schema.js";
import type { Tx } from "@earendil-works/pi-durable";
import { ExecutionContextService } from "../agents/execution-context.js";
import type { MemoryActor } from "../memory/operations.js";
import { JournalService } from "../hyperliquid/journal-service.js";
import { fillEvent, type JournalEvent } from "../hyperliquid/journal-model.js";
import { OrderDocument, OrderStore, type PreparedAction } from "../hyperliquid/orders/order-store.js";
import type { OrderView } from "../hyperliquid/orders/order-contracts.js";
import { NotificationService, deleteAgentNotifications } from "./notification-service.js";
import { NotificationDeliveryError } from "./delivery.js";

const account = `0x${"ab".repeat(20)}`;
const message = { title: "Daily review", body: "A crafted summary. Full review: m1." };
const enabled = { enabled: true, submissions: true, fills: true };
const warning = { title: "Worker paused", body: "The worker reached its failure limit.", severity: "warning" as const };
const provenance = { source: "Orchestrator", subagentId: "root", runId: "worker-run", conversationId: 1 };
function fill(tid: number, time: number, oid = 123): JournalEvent {
  return fillEvent({ coin: "BTC", px: "100000.12345", sz: "0.001", side: "B", time, startPosition: "0", dir: "Open Long", closedPnl: "0", hash: `0x${tid}`, oid, crossed: true, fee: "0.01", tid, feeToken: "USDC", twapId: null });
}
function view(id: string): OrderView {
  return { id, requestId: "request", symbol: "BTC", side: "buy", kind: "limit", size: "0.001", price: "100000", triggerPrice: null, reduceOnly: false, cloid: null, exchangeOid: "123", commandStatus: "not_sent", orderStatus: "not_sent", filledSize: null, averageFillPrice: null, updatedAt: 1, venueTimestamp: null, source: "intent", error: null };
}
function action(id: string): PreparedAction {
  return { payload: { kind: "submit", orders: [], grouping: "na", builder: { b: account as `0x${string}`, f: 0 } }, items: [view(id)] };
}

describe("Agent notification inbox and Telegram outbox", () => {
  let directory: string, db: SharedDatabase, service: NotificationService, journal: JournalService, execution: ExecutionContextService, now: number;
  const actor: MemoryActor = { agentId: "agent", userId: null, subagentId: "main:agent", runId: null, conversationId: 1, toolTaskId: 10 };
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-notifications-"));
    db = new SharedDatabase(openDatabase(join(directory, "app.sqlite"))); now = 10000;
    await db.documents(async (tx) => {
      for (const id of ["agent", "other"]) await insertAgent(tx, { id, userId: "owner", name: id, tradingAccountAddress: id === "agent" ? account : null, creationRequestId: id, createdAt: 1000, updatedAt: 1000, state: "provisioning", enabled: true, conversationId: null, initialProvider: null, initialModelId: null, error: null });
      await putSubagentDefinition(tx, { id: "main:agent", agentId: "agent", kind: "orchestrator", name: "Orchestrator", instructions: "Test", provider: "faux", modelId: "faux", tools: ["send_notification"], createdAt: 1, updatedAt: 1, description: "", thinkingLevel: "", triggers: { inboxEnabled: false, researchSources: [], workerDelegates: [], fills: false, orderChanges: false }, templateOrigin: null, enabled: true, archived: false, delegatable: false, persistent: true, conversationId: null, schedule: "", delaySeconds: 0, nextRunAt: null, completion: "save", timeoutSeconds: 300 });
    });
    execution = new ExecutionContextService(db);
    service = new NotificationService(db, "http://localhost:3003", undefined, () => now);
    journal = new JournalService(db, async () => []); journal.notifications = service;
  });
  afterEach(async () => { await journal.close(); await service.close(); await db.close(); rmSync(directory, { recursive: true, force: true }); });
  async function link(chat = 7, hash = "token-hash") {
    await deleteGateway(db, "agent", "telegram");
    await saveGatewayToken(db, { id: "test", bytes: new Uint8Array(32).fill(1) }, "agent", "telegram", hash, "test_bot");
    await bindGatewayChat(db, "agent", "telegram", chat, undefined);
  }
  async function notificationEntries(tx: Tx) {
    const index = await tx.doc(NotificationIndex);
    return Promise.all(index.ids.map(async (id) => (await tx.doc(NotificationDocument, id, null)).value));
  }
  async function editRoot(id: string, tools: string[]) {
    await db.documents(async (tx) => {
      const row = (await readSubagentDefinitions(tx, "agent")).find((item) => item.kind === "orchestrator")!;
      if (row.id !== id) await tx.retireDoc((await import("../agents/subagent-documents.js")).SubagentDefinitionDoc, row.id);
      await putSubagentDefinition(tx, { ...row, id, tools });
    });
  }
  const rows = () => service.list("agent");
  async function traceDocuments(check: (reads: { token: unknown; key: unknown }[]) => Promise<void>) {
    const original = db.documents.bind(db), reads: { token: unknown; key: unknown }[] = [];
    db.documents = <T>(change: (tx: Tx) => T | Promise<T>): Promise<T> => original((tx) => change(new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== "doc") return Reflect.get(target, property, receiver);
        return (...args: unknown[]) => { reads.push({ token: args[0], key: args[1] }); return Reflect.apply(target.doc, target, args); };
      },
    })));
    try { await check(reads); } finally { db.documents = original; }
  }

  it("hydrates only active deliveries on flush, no historical payloads on idle ticks, and only one Agent on list", async () => {
    await service.send("agent", "archive", message);
    const other = await service.send("other", "other", message);
    await link();
    const pending = await service.send("agent", "pending", message);
    expect(pending.status).toBe("queued");
    service.installSender(async () => 42);
    await traceDocuments(async (reads) => {
      await service.flush();
      expect(new Set(reads.filter((read) => read.token === NotificationDocument).map((read) => read.key))).toEqual(new Set([pending.status === "queued" ? pending.id : ""]));
      reads.length = 0;
      now += 2000; await service.flush();
      expect(reads.filter((read) => read.token === NotificationDocument)).toEqual([]);
      reads.length = 0;
      expect((await rows()).total).toBe(2);
      const notificationKeys = reads.filter((read) => read.token === NotificationDocument).map((read) => read.key);
      expect(notificationKeys).toHaveLength(2);
      expect(notificationKeys).not.toContain(other.status === "queued" ? other.id : "");
    });
    expect(await db.documents(async (tx) => [...(await tx.doc(NotificationIndex)).pendingIds])).toEqual([]);
  });

  it("persists the active delivery index across database restart and removes suppressed, failed and deleted entries", async () => {
    await link(); await service.send("agent", "recover", message);
    await journal.close(); await service.close(); await db.close();
    db = new SharedDatabase(openDatabase(join(directory, "app.sqlite")));
    journal = new JournalService(db, async () => []);
    service = new NotificationService(db, "http://localhost:3003", undefined, () => now);
    const sender = vi.fn(async () => 42); service.installSender(sender);
    await service.flush(); expect(sender).toHaveBeenCalledOnce();
    const active = () => db.documents(async (tx) => [...(await tx.doc(NotificationIndex)).pendingIds]);
    expect(await active()).toEqual([]);
    now += 2000; await service.send("agent", "failed", message);
    sender.mockRejectedValueOnce(new NotificationDeliveryError("Blocked", true));
    await service.flush(); expect(await active()).toEqual([]);
    await service.send("agent", "suppressed", message);
    expect(await active()).toHaveLength(1);
    await service.saveSettings("agent", { ...enabled, enabled: false });
    expect(await active()).toEqual([]);
    await service.saveSettings("agent", enabled); await service.send("agent", "deleted", message);
    await db.documents((tx) => deleteAgentNotifications(tx, "agent"));
    expect(await active()).toEqual([]);
    expect(await db.documents(async (tx) => [...((await tx.doc(NotificationIndex)).agentIds.agent ?? [])])).toEqual([]);
  });

  it("hydrates only account-scoped order evidence once for all fresh fill groups", async () => {
    const store = new OrderStore(db);
    const local = await store.prepare("agent", account, "local", "submit", {}, [action("local-entry")]);
    await store.prepare("other", `0x${"cd".repeat(20)}`, "unrelated", "submit", {}, [action("other-entry")]);
    await traceDocuments(async (reads) => {
      await db.documents((tx) => service.fillsTx(tx, account, [fill(50, now, 123), fill(51, now, 456)]));
      expect(reads.filter((read) => read.token === OrderDocument).map((read) => read.key)).toEqual([local.id]);
    });
    expect((await rows()).items.some((row) => row.orderRequestId === local.id)).toBe(true);
  });

  it("has only three default-on settings, validates input, and keeps history scoped and paginated", async () => {
    expect(await service.getSettings("agent")).toEqual(enabled);
    await expect(service.saveSettings("agent", { ...enabled, fills: "yes" })).rejects.toThrow("Invalid");
    await expect(service.send("agent", "bad", { ...message, title: " " })).rejects.toThrow("title");
    await expect(service.send("agent", "bad", { ...message, body: "x".repeat(12001) })).rejects.toThrow("body");
    await service.send("other", "other", message);
    for (let i = 0; i < 51; i++) { now++; await service.send("agent", `event-${i}`, message); }
    expect(await rows()).toMatchObject({ total: 51, pages: 2, page: 1, items: expect.any(Array) });
    expect((await rows()).items).toHaveLength(50);
    expect((await service.list("agent", 2)).items).toHaveLength(1);
    const first = (await rows()).items[0]!;
    await expect(service.get("other", first.id)).rejects.toMatchObject({ status: 404 });
    expect(first).not.toHaveProperty("botTokenHash"); expect(first).not.toHaveProperty("readAt");
    await expect(service.list("agent", 0)).rejects.toThrow("page");
  });

  it("atomically patches preferences only for an authorized same-Agent orchestrator", async () => {
    await editRoot("main:agent", ["send_notification", "update_agent_configuration"]);
    const root = { ...actor, subagentId: "main:agent" };
    await service.saveSettings("agent", { enabled: true, submissions: false, fills: true });
    expect(await service.patchFromTool(root, { fills: false }, execution)).toEqual({ before: { enabled: true, submissions: false, fills: true }, after: { enabled: true, submissions: false, fills: false } });
    await expect(service.patchFromTool({ ...root, runId: "worker-run" }, { enabled: false }, execution)).rejects.toMatchObject({ status: 403 });
    await expect(service.patchFromTool({ ...root, agentId: "other" }, { enabled: false }, execution)).rejects.toMatchObject({ status: 403 });
    await editRoot("main:agent", []);
    await expect(service.patchFromTool(root, { enabled: false }, execution)).rejects.toMatchObject({ status: 403 });
    expect(await service.getSettings("agent")).toEqual({ enabled: true, submissions: false, fills: false });
  });

  it("keeps unlinked notifications web-only and never sends an old backlog when linked", async () => {
    const sender = vi.fn(async () => 42); service.installSender(sender);
    const result = await service.send("agent", "event", message);
    expect(await service.send("agent", "event", message)).toEqual(result);
    expect((await rows()).items[0]!.delivery).toBe("web_only");
    await link(); await service.flush(); expect(sender).not.toHaveBeenCalled();
    await service.send("agent", "new", message); await service.flush();
    expect(sender).toHaveBeenCalledOnce();
    expect(sender.mock.calls[0]).toBeDefined();
    expect((await rows()).items.some((row) => row.delivery === "sent")).toBe(true);
  });

  it("suppresses pending delivery and all new producers when disabled, retaining child selections and history", async () => {
    await link(); await service.send("agent", "pending", message);
    await service.saveSettings("agent", { enabled: false, submissions: false, fills: true });
    expect((await rows()).items[0]!.delivery).toBe("suppressed");
    expect(await service.send("agent", "disabled", message)).toEqual({ status: "disabled" });
    expect(await service.sendFromTool(actor, message, execution)).toEqual({ status: "disabled" });
    const sender = vi.fn(async () => 42); service.installSender(sender); await service.flush(); expect(sender).not.toHaveBeenCalled();
    now += 1000; await service.saveSettings("agent", { enabled: true, submissions: false, fills: true });
    expect(await service.getSettings("agent")).toEqual({ enabled: true, submissions: false, fills: true });
    expect(await service.sendFromTool(actor, message, execution)).toEqual({ status: "disabled" });
    expect(await service.send("agent", "disabled", message)).toEqual({ status: "disabled" });
    expect((await rows()).total).toBe(1);
  });

  it.each([
    { state: "ready", master: false, linked: true },
    { state: "stopping", master: true, linked: true },
    { state: "stopped", master: true, linked: true },
    { state: "stopped", master: false, linked: true },
    { state: "ready", master: true, linked: false },
  ])("persists system warnings as web-only for $state, enabled=$master, linked=$linked", async ({ state, master, linked }) => {
    await db.documents((tx) => updateAgent(tx, "agent", { state: state as "ready" | "stopping" | "stopped" }));
    await service.saveSettings("agent", { ...enabled, enabled: master });
    if (linked) await link();
    const sender = vi.fn(async () => 42); service.installSender(sender);
    const result = await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
    expect(result).toEqual({ id: expect.any(String), created: true });
    expect(await service.get("agent", result.id)).toMatchObject({ ...warning, ...provenance, category: "message", delivery: "web_only", attempts: 0 });
    expect(await db.documents(async (tx) => { const row = (await tx.doc(NotificationDocument, result.id, null)).value!; return { chatId: row.chatId, botTokenHash: row.botTokenHash }; })).toEqual({ chatId: null, botTokenHash: null });
    expect(await db.documents(async (tx) => [...(await tx.doc(NotificationIndex)).operationKeys])).toEqual([]);
    await service.flush(); expect(sender).not.toHaveBeenCalled();
    await db.documents((tx) => updateAgent(tx, "agent", { state: "ready" }));
    await service.saveSettings("agent", enabled); await link();
    await service.flush(); expect(sender).not.toHaveBeenCalled();
    expect(await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance))).toEqual({ id: result.id, created: false });
    expect((await rows()).total).toBe(1);
    expect((await rows()).items[0]!.delivery).toBe("web_only");
  });

  it("delivers system warnings independently of order notification selections and deduplicates across restarts", async () => {
    await link();
    await service.saveSettings("agent", { enabled: true, submissions: false, fills: false });
    const result = await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
    expect(result.created).toBe(true);
    expect((await rows()).items[0]!.delivery).toBe("pending");
    await service.close(); service = new NotificationService(db, "http://localhost:3003", undefined, () => now);
    expect(await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", { ...warning, body: "Replay" }, provenance))).toEqual({ id: result.id, created: false });
    expect((await rows()).items[0]!.body).toBe(warning.body);
    const sender = vi.fn(async () => 42); service.installSender(sender); await service.flush();
    expect(sender).toHaveBeenCalledOnce();
    expect((await rows()).items[0]!.delivery).toBe("sent");
    const other = await db.documents((tx) => service.systemWarningTx(tx, "other", "worker:root:paused", warning, { source: "Worker" }));
    expect(other).toEqual({ id: expect.any(String), created: true });
    expect(other.id).not.toBe(result.id);
  });

  it.each(["disabled", "stopping", "stopped"])("rechecks %s before delivering pending system warnings", async (state) => {
    await link();
    await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
    if (state === "disabled") await service.saveSettings("agent", { ...enabled, enabled: false });
    else await db.documents((tx) => updateAgent(tx, "agent", { state: state as "ready" | "stopping" | "stopped" }));
    const sender = vi.fn(async () => 42); service.installSender(sender); await service.flush();
    expect(sender).not.toHaveBeenCalled();
    expect((await rows()).items[0]!.delivery).toBe("suppressed");
  });

  it("keeps system event keys separate from disabled backend receipts and preserves ordinary lifecycle rules", async () => {
    await service.saveSettings("agent", { ...enabled, enabled: false });
    expect(await service.send("agent", "worker:root:paused", message)).toEqual({ status: "disabled" });
    const result = await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
    expect(result.created).toBe(true);
    await service.saveSettings("agent", enabled);
    expect(await service.send("agent", "worker:root:paused", message)).toEqual({ status: "disabled" });
    await db.documents((tx) => updateAgent(tx, "agent", { state: "stopped" }));
    expect(await service.send("agent", "stopped", message)).toEqual({ status: "disabled" });
    expect((await rows()).total).toBe(1);
  });

  it("validates system warnings and rolls them back with their source transaction", async () => {
    for (const eventKey of [" ", "x".repeat(201)]) {
      await expect(db.documents((tx) => service.systemWarningTx(tx, "agent", eventKey, warning, provenance))).rejects.toThrow("event key");
    }
    await expect(db.documents((tx) => service.systemWarningTx(tx, "agent", "bad", { ...warning, title: " " }, provenance))).rejects.toThrow("title");
    await expect(db.documents((tx) => service.systemWarningTx(tx, "agent", "bad", { ...warning, body: "x".repeat(12001) }, provenance))).rejects.toThrow("body");
    await expect(db.documents((tx) => service.systemWarningTx(tx, "missing", "event", warning, provenance))).rejects.toMatchObject({ status: 404 });
    await expect(db.documents(async (tx) => {
      await service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance);
      throw new Error("Rollback");
    })).rejects.toThrow("Rollback");
    expect((await rows()).total).toBe(0);
    expect(await db.documents(async (tx) => (await tx.doc(NotificationSettingsDocument, "agent", null)).initialized)).toBe(false);
    const result = await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
    expect(result.created).toBe(true);
  });

  it("publishes a system warning only when the caller signals the committed change", async () => {
    const controller = new AbortController(), publish = vi.fn();
    const watching = service.watch("agent", controller.signal, publish);
    try {
      await db.documents((tx) => service.systemWarningTx(tx, "agent", "worker:root:paused", warning, provenance));
      expect(publish).toHaveBeenCalledOnce();
      service.changed("agent");
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    } finally { controller.abort(); await watching; }
  });

  it("enforces trusted tool permissions, returns one receipt across restarts, and rejects changed replay arguments", async () => {
    const result = await service.sendFromTool(actor, message, execution);
    await service.close(); service = new NotificationService(db, "http://localhost:3003", undefined, () => now);
    expect(await service.sendFromTool(actor, message, execution)).toEqual(result);
    await expect(service.sendFromTool(actor, { ...message, body: "different" }, execution)).rejects.toMatchObject({ status: 409 });
    await editRoot("main:agent", []);
    await expect(service.sendFromTool({ ...actor, toolTaskId: 11 }, message, execution)).rejects.toMatchObject({ status: 403 });
    await expect(service.sendFromTool({ ...actor, subagentId: null, toolTaskId: 12 }, message, execution)).rejects.toMatchObject({ status: 403 });
    expect((await rows()).total).toBe(1);
  });

  it("persists Telegram message IDs and resumes long messages after a chunk failure and restart", async () => {
    await link();
    const sender = vi.fn(async () => 42).mockResolvedValueOnce(41).mockRejectedValueOnce(new NotificationDeliveryError("Temporary"));
    service.installSender(sender);
    await service.send("agent", "long", { ...message, body: "😀".repeat(5500) });
    await service.flush(); now += 1100; await service.flush();
    expect(sender).toHaveBeenCalledTimes(2);
    expect(await db.documents(async (tx) => { const row = (await notificationEntries(tx))[0]!; return { messageIds: [...row.messageIds], delivery: row.delivery }; })).toMatchObject({ messageIds: [41], delivery: "pending" });
    await service.close(); now += 10000;
    service = new NotificationService(db, "http://localhost:3003", undefined, () => now);
    const resumed = vi.fn(async () => 43); service.installSender(resumed);
    await service.flush();
    expect(resumed).toHaveBeenCalledOnce();
    expect(await db.documents(async (tx) => { const row = (await notificationEntries(tx))[0]!; return { messageIds: [...row.messageIds], delivery: row.delivery }; })).toMatchObject({ messageIds: [41,43], delivery: "sent" });
  });

  it("honors Telegram retry_after and gives permanent failures an explicit status", async () => {
    await link();
    const sender = vi.fn(async () => 42).mockRejectedValueOnce(new NotificationDeliveryError("Rate limited", false, 60000)); service.installSender(sender);
    await service.send("agent", "limited", message); await service.flush(); now += 59999; await service.flush();
    expect(sender).toHaveBeenCalledOnce(); now++; await service.flush(); expect(sender).toHaveBeenCalledTimes(2);
    now += 1100; sender.mockRejectedValueOnce(new NotificationDeliveryError("Bot blocked", true));
    await service.send("agent", "blocked", message); await service.flush();
    expect((await rows()).items.find((row) => row.title === message.title && row.delivery === "failed")?.error).toBe("Bot blocked");
  });

  it("never redirects queued messages to a different bot or linked chat", async () => {
    await link(); await service.send("agent", "event", message); await link(8, "new-token");
    const sender = vi.fn(async () => 42); service.installSender(sender); await service.flush();
    expect(sender).not.toHaveBeenCalled(); expect((await rows()).items[0]!.delivery).toBe("suppressed");
  });

  it("aborts in-flight delivery and joins it before closing", async () => {
    await link();
    let started!: () => void; const sending = new Promise<void>((resolve) => { started = resolve; });
    service.installSender(async (_target, _text, signal) => { started(); return new Promise<number>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true }); }); });
    await service.send("agent", "event", message);
    const flushed = service.flush(); await sending; await service.close(); await flushed;
    expect((await rows()).items[0]!.delivery).toBe("pending");
  });

  it("notifies all newly observed account fills, including external activity, but not old imports, corrections or duplicates", async () => {
    const old = fill(1, 500), current = fill(2, now);
    await journal.ingest(account, "fill", [old, current]);
    await journal.ingest(account, "fill", [old, current]);
    await journal.ingest(account, "fill", [{ ...current, fee: "0.02" }]);
    expect((await rows()).total).toBe(1);
    expect((await rows()).items[0]).toMatchObject({ category: "fill", source: "Account fill · external/unknown" });
    expect((await rows()).items[0]!.body).toContain("0.001 BTC @ 100000.12345");
    await service.saveSettings("agent", { ...enabled, fills: false });
    await journal.ingest(account, "fill", [fill(3, now)]); now += 1000;
    await service.saveSettings("agent", enabled);
    await journal.ingest(account, "fill", [fill(4, now - 1), fill(5, now)]);
    expect((await rows()).total).toBe(2);
  });

  it("groups execution fragments observed together by order, without mixing different orders", async () => {
    await journal.ingest(account, "fill", [fill(20, now, 123), fill(21, now, 123), fill(22, now, 456)]);
    expect((await rows()).total).toBe(2);
    expect((await rows()).items.some((row) => row.body.includes("2 executions observed together"))).toBe(true);
    await journal.ingest(account, "fill", [fill(20, now, 123), fill(21, now, 123), fill(22, now, 456)]);
    expect((await rows()).total).toBe(2);
  });

  it("queues order outcomes atomically and aggregates legs without duplicating normal reconciliation", async () => {
    const store = new OrderStore(db); store.notifications = service;
    const request = await store.prepare("agent", account, "request", "submit", {}, [action("entry"), action("stop")]);
    const actions = await store.actions(request.id);
    await store.outcome(actions[0]!.id, "done", [{ ...view("entry"), commandStatus: "accepted", orderStatus: "open" }], "exchange_response");
    expect((await rows()).total).toBe(0);
    await store.outcome(actions[1]!.id, "done", [{ ...view("stop"), commandStatus: "rejected", error: "Rejected protection" }], "exchange_response");
    expect((await rows()).total).toBe(1);
    expect((await rows()).items[0]).toMatchObject({ title: "Order submission partially accepted", severity: "warning" });
    await store.outcome(actions[0]!.id, "done", [{ ...view("entry"), commandStatus: "reconciled", orderStatus: "filled" }], "reconciliation");
    expect((await rows()).total).toBe(1);
    await journal.ingest(account, "fill", [fill(6, now)]);
    expect((await rows()).items.some((row) => row.category === "fill" && row.orderRequestId === request.id)).toBe(true);
  });

  it("reports unknown submissions honestly, then sends exactly one resolution notification", async () => {
    const store = new OrderStore(db); store.notifications = service;
    const request = await store.prepare("agent", account, "request", "submit", {}, [action("entry")]);
    const saved = (await store.actions(request.id))[0]!;
    await store.outcome(saved.id, "unknown", [{ ...view("entry"), commandStatus: "unknown", orderStatus: "unknown" }], "exchange_response");
    expect((await rows()).items[0]!.title).toContain("unknown");
    await store.outcome(saved.id, "done", [{ ...view("entry"), commandStatus: "reconciled", orderStatus: "open" }], "reconciliation");
    await store.outcome(saved.id, "done", [{ ...view("entry"), commandStatus: "reconciled", orderStatus: "filled" }], "reconciliation");
    expect((await rows()).total).toBe(2);
    expect((await rows()).items.some((row) => row.title === "Order submission outcome resolved")).toBe(true);
  });

  it("warns after a crash during one leg even when later legs remain unattempted", async () => {
    const store = new OrderStore(db); store.notifications = service;
    const request = await store.prepare("agent", account, "interrupted", "submit", {}, [action("entry"), action("unattempted")]);
    const first = (await store.actions(request.id))[0]!;
    await store.begin(first);
    await store.recover();
    expect((await rows()).items).toMatchObject([{ title: "Order submission outcome unknown", severity: "warning" }]);
    expect((await rows()).items[0]!.body).toContain("not_sent");
    expect((await store.actions(request.id))[1]!.state).toBe("prepared");
    await store.recover(); expect((await rows()).total).toBe(1);
    await store.outcome(first.id, "done", [{ ...view("entry"), commandStatus: "reconciled", orderStatus: "open" }], "reconciliation");
    expect((await rows()).total).toBe(2);
  });

  it("rolls back notification creation with its source transaction and cascades Agent-owned records", async () => {
    const event = fill(7, now);
    await expect(db.documents(async (tx) => { await service.fillsTx(tx, account, [event]); throw new Error("Rollback"); })).rejects.toThrow("Rollback");
    expect((await rows()).total).toBe(0);
    await service.sendFromTool(actor, message, execution);
    await db.documents(async (tx) => { await deleteAgentNotifications(tx, "agent"); await deleteAgent(tx, "agent"); });
    expect(await db.documents(async (tx) => [...(await tx.doc(NotificationIndex)).ids])).toEqual([]);
    expect(await db.documents(async (tx) => [...(await tx.doc(NotificationIndex)).operationKeys])).toEqual([]);
    expect(await db.documents(async (tx) => (await tx.doc(NotificationSettingsDocument, "agent", null)).initialized)).toBe(false);
  });

  it("pushes invalidations to an Agent watcher and releases it on abort", async () => {
    const controller = new AbortController(), publish = vi.fn();
    const watching = service.watch("agent", controller.signal, publish);
    expect(publish).toHaveBeenCalledOnce();
    await service.send("other", "other", message); expect(publish).toHaveBeenCalledOnce();
    await service.send("agent", "event", message);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    controller.abort(); await watching;
  });
});
