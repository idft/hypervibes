import { updateAgent } from "../../db/agent-schema.js";
import { SubagentRunDoc, readSubagentDefinitions, readSubagentRuns, putSubagentDefinition } from "../../agents/subagent-documents.js";
import { orderDocuments, OrderIndex } from "./order-store.js";
import { copyDocumentValue } from "../../db/document-value.js";
import { RiskSettingsDocument } from "../../db/risk-schema.js";
import { putJournalEntry, flushJournalIndexes } from "../journal-documents.js";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { HttpTransport } from "@nktkas/hyperliquid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionContextService } from "../../agents/execution-context.js";
import { type SubagentRow } from "../../db/subagent-schema.js";
import { memoryFixture } from "../../memory/test-fixture.js";
import { journalDecisionAudit, windowFillAudit } from "../../memory/decision-audit.js";
import { OrderService } from "./order-service.js";
import { RiskSettingsService, observeHostRisk } from "./risk-settings.js";
import type { OrderInput } from "./order-contracts.js";
import { Check } from "typebox/value";
import { HostPreflightSchema } from "./order-preflight.js";
const address = `0x${"ab".repeat(20)}`;
const protectedOrder: OrderInput = { symbol: "BTC", side: "buy", order_type: "limit", size: "0.001", price: "100000", take_profits: [{ trigger_price: "110000", size: "0.001" }], stop_losses: [{ trigger_price: "90000", size: "0.001" }] };
describe("persisted order admission boundary", () => {
  let f: Awaited<ReturnType<typeof memoryFixture>>, execution: ExecutionContextService, service: OrderService, risk: RiskSettingsService;
  let resting: { coin: string; oid: number; sz: string; origSz?: string; limitPx: string; reduceOnly: boolean; cloid?: string }[];
  let root: SubagentRow, positions: { coin: string; szi: string }[], now: number, sends: number, failTransport: boolean;
  let btcMid: string, failReads: Set<string>, onMids: (() => Promise<void>) | undefined, authorityReads: number;
  beforeEach(async () => {
    f = await memoryFixture();
    await f.db.documents((tx) => updateAgent(tx, "agent", { state: "ready" }));
    now = f.now + 100000; sends = 0; failTransport = false; positions = []; resting = [];
    btcMid = "100000"; failReads = new Set(); onMids = undefined; authorityReads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    root = await f.db.documents(async (tx) => {
      const existing = (await readSubagentDefinitions(tx, "agent"))[0]!;
      const row: SubagentRow = { ...existing, id: "root", kind: "orchestrator", name: "Root", instructions: "Observe", tools: ["record_trade_decision", "submit_orders", "cancel_orders", "cancel_all_orders"] };
      await putSubagentDefinition(tx, row); return row;
    });
    execution = new ExecutionContextService(f.db);
    vi.spyOn(execution, "resolve").mockImplementation(async (_agentId, api) => {
      if (api.conversationId === 2) return { actor: { agentId: "agent", userId: null, subagentId: root.id, runId: null, conversationId: 2, toolTaskId: api.taskId }, config: root };
      const run = await f.db.documents(async (tx) => (await readSubagentRuns(tx, "agent")).find((r) => r.conversationId === api.conversationId));
      if (!run) throw new Error("Unbound test conversation");
      return { actor: { agentId: "agent", userId: null, subagentId: run.subagentId, runId: run.id, conversationId: api.conversationId, toolTaskId: api.taskId }, config: run.config };
    });
    risk = new RiskSettingsService(f.db);
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { type?: string; action?: { orders?: unknown[] } };
      if (body.action) {
        sends++;
        if (failTransport) throw new Error("Lost after venue acceptance");
        return Response.json({ status: "ok", response: { type: "order", data: { statuses: (body.action.orders ?? []).map((_, index) => index ? "waitingForFill" : { filled: { oid: 123, totalSz: "0.001", avgPx: "100000" } }) } } });
      }
      if (body.type && failReads.has(body.type)) throw new Error(`Fixture read failure: ${body.type}`);
      if (body.type === "meta") return Response.json({ universe: [{ name: "BTC", szDecimals: 5 }, { name: "ETH", szDecimals: 4 }] });
      if (body.type === "allMids") { await onMids?.(); return Response.json({ BTC: btcMid, ETH: "2000" }); }
      if (body.type === "clearinghouseState") return Response.json({ marginSummary: { accountValue: "1000" }, assetPositions: positions.map((position) => ({ position: { ...position, entryPx: "100000" } })) });
      if (body.type === "spotClearinghouseState") return Response.json({ balances: [] });
      if (body.type === "frontendOpenOrders") return Response.json(resting);
      if (body.type === "orderStatus") return Response.json({ status: "unknownOid" });
      throw new Error(`Unexpected request ${body.type}`);
    }));
    service = new OrderService(f.db, new HttpTransport(), { account: async () => address, authority: async () => { authorityReads++; return { account: address, privateKey: `0x${"12".repeat(32)}`, builder: { b: `0x${"ef".repeat(20)}` as `0x${string}`, f: 10 } }; } });
    service.installAdmission(execution); await service.recover(); service.start();
  });
  afterEach(async () => { await service.close(); await f.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  async function authority(config = root, conversation = 2) {
    if (config.kind === "worker") await f.db.documents(async (tx) => { (await tx.doc(SubagentRunDoc, `run-${config.id}`, null)).value!.config = config; });
    const api = { conversationId: conversation, taskId: 100, getTask: async (id: number) => ({ id, conversationId: conversation }) } as unknown as ToolExecutionApi;
    return { actor: (await execution.resolve("agent", api, context)).actor, handle: await service.executionHandle("agent", api, context) };
  }
  const provenance = (key: string) => f.db.documents(async (tx) => copyDocumentValue((await orderDocuments(tx)).find((d) => d.request?.requestKey === key)?.provenance));
  const auditEvents = (source: string) => f.db.documents(async (tx) => copyDocumentValue((await orderDocuments(tx)).flatMap((d) => d.events.filter((e) => e.source === source))));
  const enabled = (patch: Record<string, unknown> = {}) => risk.save("agent", { tradingEnabled: true, allowedInstruments: null, maxOrderNotional: null, maxTotalNotional: null, ...patch });
  it("rejects forged handles and enforces only risk settings before sending", async () => {
    await expect(service.submit("owner", "agent", { request_id: "forged", orders: [protectedOrder] }, undefined, { mode: "user_directed" })).rejects.toThrow("verified model execution");
    const a = await authority();
    await expect(service.submit("owner", "agent", { request_id: "disabled", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("disabled");
    await enabled({ allowedInstruments: ["ETH"] });
    await expect(service.submit("owner", "agent", { request_id: "disallowed-coin", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("not in this Agent's allowed instruments");
    await enabled({ allowedInstruments: ["BTC"], maxOrderNotional: "50" });
    await expect(service.submit("owner", "agent", { request_id: "over-order-cap", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum order notional");
    await enabled({ maxOrderNotional: "1000", maxTotalNotional: "150" });
    await expect(service.submit("owner", "agent", { request_id: "under-total", orders: [protectedOrder] }, undefined, a.handle)).resolves.toBeDefined();
    positions = [{ coin: "BTC", szi: "0.001" }];
    await expect(service.submit("owner", "agent", { request_id: "over-total", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum total notional");
    expect(sends).toBe(1);
  });
  it("allows entries without attached TP/SL (prompt-level protection) and ungranted tools fail closed", async () => {
    await enabled();
    const a = await authority();
    const bare = { ...protectedOrder, take_profits: undefined, stop_losses: undefined };
    const result = await service.submit("owner", "agent", { request_id: "prompt-protected", orders: [bare] }, undefined, a.handle);
    expect(result.results[0]!.symbol).toBe("BTC");
    const analyst = (await f.db.documents(async (tx) => (await readSubagentDefinitions(tx, "agent")).find((r) => r.id === "analyst")))!;
    const b = await authority(analyst, 1);
    await expect(service.submit("owner", "agent", { request_id: "no-tools", orders: [protectedOrder] }, undefined, b.handle)).rejects.toThrow("Order mutation permission not selected");
    expect(sends).toBe(1);
  });
  it("reserves pending/recent local exposure so concurrent workers cannot exceed the total cap", async () => {
    await enabled({ maxTotalNotional: "150" });
    const worker = (await f.db.documents(async (tx) => (await readSubagentDefinitions(tx, "agent")).find((r) => r.id === "reviewer")))!;
    worker.tools = ["record_trade_decision", "submit_orders"];
    const a = await authority();
    const b = await authority(worker, 3);
    const results = await Promise.allSettled([
      service.submit("owner", "agent", { request_id: "root-entry", orders: [protectedOrder] }, undefined, a.handle),
      service.submit("owner", "agent", { request_id: "worker-entry", orders: [protectedOrder] }, undefined, b.handle),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(sends).toBe(1);
    expect(await f.db.documents(async (tx) => ({ total: (await tx.doc(OrderIndex)).requests.length }))).toMatchObject({ total: 1 });
  });
  it("resolves venue fills to local requests and keeps external/unmatched coverage explicit", async () => {
    await enabled();
    const a = await authority();
    const decision = await f.services().memory.recordDecision(f.analyst, "decision:optional", { topic: "entry", instrument: "BTC", summary: "Entry", content: "Layering rationale", payload: { version: 1, action: "enter", direction: "long", reason: "Strategy", researchRefs: [], plan: "TP/SL" } });
    const result = await service.submit("owner", "agent", { request_id: "attributed-order", decision_ref: decision.ref, orders: [protectedOrder] }, undefined, a.handle);
    await f.db.documents((tx) => updateAgent(tx, "agent", { tradingAccountAddress: address }));
    await f.db.documents((tx) => updateAgent(tx, "other", { tradingAccountAddress: `0x${"cd".repeat(20)}` }));
    for (const [id, raw] of [["local-fill", { oid: 123, cloid: result.results[0]!.cloid }], ["external-fill", { oid: 999 }]] as const) await f.db.documents(async (tx) => { await putJournalEntry(tx, address, { id, kind: "fill", time: now, data: JSON.stringify({ raw }), balance: null, active: true, noteCount: 0 }); await flushJournalIndexes(tx); });
    await f.db.documents(async (tx) => { await putJournalEntry(tx, address, { id: "trade", kind: "trade", time: now, data: JSON.stringify({ parts: [{ eventId: "local-fill" }, { eventId: "external-fill" }] }), balance: null, active: true, noteCount: 0 }); await flushJournalIndexes(tx); });
    const audit = await journalDecisionAudit(f.db, "agent", "trade");
    expect(audit.items).toContainEqual(expect.objectContaining({ fillId: "local-fill", requestId: "attributed-order", decisionRef: decision.ref }));
    expect(audit.items).toContainEqual(expect.objectContaining({ fillId: "external-fill", requestId: null }));
    await expect(journalDecisionAudit(f.db, "other", "trade")).rejects.toThrow("not found");
    const first = await windowFillAudit(f.db, "agent", now, now + 1, 1);
    const second = await windowFillAudit(f.db, "agent", now, now + 1, 1, first.next!);
    expect(first.items).toHaveLength(1); expect(second.items).toHaveLength(1);
    expect(first.items[0]!.fillId).not.toBe(second.items[0]!.fillId);
  });
  it("records verified submit/cancel origins and does not reattribute request retries", async () => {
    await enabled();
    const a = await authority();
    const submit = { request_id: "origin-entry", orders: [protectedOrder] };
    await service.submit("owner", "agent", submit, undefined, a.handle);
    const origin = await provenance("origin-entry");
    expect(origin).toMatchObject({ agentId: "agent", producerSubagentId: "root", sourceRunId: null, conversationId: 2, toolTaskId: 100 });
    await service.submit("owner", "agent", submit, undefined, a.handle);
    expect(await provenance("origin-entry")).toEqual(origin);
    // Empty cancel-all still records who captured the empty target set.
    await service.cancelAll("owner", "agent", { request_id: "origin-cancel" }, undefined, a.handle);
    expect(await provenance("origin-cancel")).toMatchObject({ producerSubagentId: "root", toolTaskId: 100 });
    await expect(service.cancelAll("owner", "agent", { request_id: "forged-cancel" }, undefined, {})).rejects.toThrow("verified model execution");
    expect(await service.store.request("agent", "forged-cancel")).toBeUndefined();
  });
  it("allows layering, shorts, and multiple orders without research, decisions or attached protection", async () => {
    await enabled();
    positions = [{ coin: "BTC", szi: "0.05" }];
    resting = [{ coin: "BTC", oid: 42, sz: "0.01", limitPx: "90000", reduceOnly: false }];
    const a = await authority();
    const bare: OrderInput = { symbol: "BTC", side: "buy", order_type: "limit", size: "0.001", price: "95000" };
    await service.submit("owner", "agent", { request_id: "layer-one", orders: [bare] }, undefined, a.handle);
    await service.submit("owner", "agent", { request_id: "layer-two", orders: [{ ...bare, price: "90000" }] }, undefined, a.handle);
    await service.submit("owner", "agent", { request_id: "multi-short", orders: [{ ...bare, side: "sell" }, { ...bare, price: "85000" }] }, undefined, a.handle);
    expect(sends).toBe(4);
  });
  it("uses each order's own price, without sub-cent rounding or a batch-cap bypass", async () => {
    const a = await authority();
    await enabled({ maxOrderNotional: "50" });
    const small: OrderInput = { symbol: "ETH", side: "buy", order_type: "limit", size: "0.01", price: "2000" };
    await expect(service.submit("owner", "agent", { request_id: "multi-price", orders: [small, protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum order notional");
    await enabled({ maxOrderNotional: "100" });
    await expect(service.submit("owner", "agent", { request_id: "fraction-over-cap", orders: [{ ...protectedOrder, price: "100001", take_profits: [], stop_losses: [] }] }, undefined, a.handle)).rejects.toThrow("maximum order notional");
    await enabled({ maxTotalNotional: "150" });
    await expect(service.submit("owner", "agent", { request_id: "batch-over-cap", orders: [protectedOrder, protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum total notional");
    expect(sends).toBe(0);
  });
  it("counts short positions and remaining resting orders, but not reduce-only protection", async () => {
    const a = await authority();
    await enabled({ maxTotalNotional: "150" });
    positions = [{ coin: "BTC", szi: "-0.001" }];
    await expect(service.submit("owner", "agent", { request_id: "short-cap", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum total notional");
    positions = [];
    resting = [{ coin: "BTC", oid: 42, sz: "0.001", origSz: "0.01", limitPx: "90000", reduceOnly: false }];
    await expect(service.submit("owner", "agent", { request_id: "pending-cap", orders: [protectedOrder] }, undefined, a.handle)).rejects.toThrow("maximum total notional");
    resting[0]!.reduceOnly = true;
    await service.submit("owner", "agent", { request_id: "protection-ignored", orders: [protectedOrder] }, undefined, a.handle);
    expect(sends).toBe(1);
  });
  it("does not count a venue resting order twice when it is also stored locally", async () => {
    const a = await authority();
    await enabled({ maxTotalNotional: "250" });
    const result = await service.submit("owner", "agent", { request_id: "first-local", orders: [protectedOrder] }, undefined, a.handle);
    resting = [{ coin: "BTC", oid: 123, sz: "0.001", limitPx: "100000", reduceOnly: false, cloid: result.results[0]!.cloid! }];
    await service.submit("owner", "agent", { request_id: "second-local", orders: [protectedOrder] }, undefined, a.handle);
    expect(sends).toBe(2);
  });
  it("revalidates unsent orders against current limits, but replays committed outcomes after disabling", async () => {
    const a = await authority();
    await enabled();
    const input = { request_id: "prepared-before-change", orders: [protectedOrder] };
    vi.spyOn(service.store, "begin").mockRejectedValueOnce(new Error("Before send"));
    await expect(service.submit("owner", "agent", input, undefined, a.handle)).rejects.toThrow("Before send");
    await risk.save("agent", { tradingEnabled: false, allowedInstruments: null, maxOrderNotional: null, maxTotalNotional: null });
    await expect(service.submit("owner", "agent", input, undefined, a.handle)).rejects.toThrow("disabled");
    expect(sends).toBe(0);
    await enabled();
    const sent = await service.submit("owner", "agent", input, undefined, a.handle);
    await risk.save("agent", { tradingEnabled: false, allowedInstruments: ["ETH"], maxOrderNotional: "1", maxTotalNotional: "1" });
    expect(await service.submit("owner", "agent", input, undefined, a.handle)).toEqual(sent);
    await service.submit("owner", "agent", { request_id: "always-reduce", orders: [{ symbol: "BTC", side: "sell", order_type: "limit", size: "0.001", price: "100000", reduce_only: true }] }, undefined, a.handle);
    expect(sends).toBe(2);
  });
  it("reports exact BTC host-cap results and observes cap changes without prompts", async () => {
    const a = await authority(); btcMid = "76096";
    await enabled({ maxOrderNotional: "500", maxTotalNotional: "1000" });
    const order: OrderInput = { symbol: "BTC", side: "buy", order_type: "limit", size: "0.01", price: "76096" };
    const blocked = await service.preflight("owner", "agent", { orders: [order] }, a.handle);
    expect(blocked.status).toBe("blocked");
    expect(blocked.orders[0]).toMatchObject({ openingNotional: "760.96", orderIndex: 0 });
    expect(blocked.checks).toContainEqual(expect.objectContaining({ code: "max_order_notional_exceeded", orderIndexes: [0] }));
    const small = await service.preflight("owner", "agent", { orders: [{ ...order, size: "0.003" }] }, a.handle);
    expect(small.status).toBe("pass");
    expect(small.orders[0]!.openingNotional).toBe("228.288");
    expect(small.planFingerprint).not.toBe(blocked.planFingerprint);
    await enabled({ maxOrderNotional: "800", maxTotalNotional: "1000" });
    const raised = await service.preflight("owner", "agent", { orders: [order] }, a.handle);
    expect(raised.status).toBe("pass");
    expect(raised.policyRevision).not.toBe(blocked.policyRevision);
    expect(raised.planFingerprint).toBe(blocked.planFingerprint);
    for (const report of [blocked, small, raised]) expect(Check(HostPreflightSchema, report)).toBe(true);
    expect(authorityReads).toBe(0);
    expect(sends).toBe(0);
    expect(await f.db.documents(async (tx) => (await tx.doc(OrderIndex)).requests.length)).toBe(0);
  });
  it("uses the same gross batch, position, pending and protection accounting in preflight", async () => {
    const a = await authority();
    await enabled({ maxOrderNotional: "150", maxTotalNotional: "250" });
    const batch = await service.preflight("owner", "agent", { orders: [protectedOrder, protectedOrder, protectedOrder] }, a.handle);
    expect(batch.status).toBe("blocked");
    expect(batch.aggregate.projectedExposure).toBe("300");
    expect(batch.checks).toContainEqual(expect.objectContaining({ code: "total_notional", status: "blocked", orderIndexes: [0, 1, 2] }));
    const first = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(first.aggregate.projectedExposure).toBe("100"); // Attached TP/SL are not extra opening orders.
    await service.submit("owner", "agent", { request_id: "pending-for-preflight", orders: [protectedOrder] }, undefined, a.handle);
    positions = [{ coin: "BTC", szi: "-0.001" }];
    const consumed = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(consumed.status).toBe("blocked");
    expect(consumed.aggregate.projectedExposure).toBe("300");
    // Non-reduce-only reversal orders count in full, not just the net opening portion.
    const reversal = await service.preflight("owner", "agent", { orders: [{ ...protectedOrder, size: "0.002", take_profits: [], stop_losses: [] }] }, a.handle);
    expect(reversal.aggregate.projectedExposure).toBe("400");
    await enabled({ tradingEnabled: false, maxOrderNotional: "1", maxTotalNotional: "1" });
    const protective = await service.preflight("owner", "agent", { orders: [{ symbol: "BTC", side: "buy", order_type: "stop_loss", size: "0.001", trigger_price: "110000" }] }, a.handle);
    expect(protective.status).toBe("pass");
    expect(protective.orders[0]).toMatchObject({ reduceOnly: true, openingNotional: "0" });
    expect(sends).toBe(1);
  });
  it("uses exact decimal boundaries and reports specific unknown evidence", async () => {
    const a = await authority(); btcMid = "76096";
    const order: OrderInput = { symbol: "BTC", side: "buy", order_type: "limit", size: "0.003", price: "76096" };
    await enabled({ maxOrderNotional: "228.288", maxTotalNotional: "228.288" });
    expect((await service.preflight("owner", "agent", { orders: [order] }, a.handle)).status).toBe("pass");
    await enabled({ maxOrderNotional: "228.287999999999999999999999" });
    expect((await service.preflight("owner", "agent", { orders: [order] }, a.handle)).status).toBe("blocked");
    await enabled({ maxOrderNotional: "500", maxTotalNotional: "1000" });
    failReads.add("allMids");
    const quotes = await service.preflight("owner", "agent", { orders: [order] }, a.handle);
    expect(quotes.status).toBe("unknown");
    expect(quotes.checks).toContainEqual(expect.objectContaining({ code: "market_quotes_unknown", status: "unknown" }));
    failReads.clear(); failReads.add("clearinghouseState");
    const positionsUnknown = await service.preflight("owner", "agent", { orders: [order] }, a.handle);
    expect(positionsUnknown.status).toBe("unknown");
    expect(positionsUnknown.checks).toContainEqual(expect.objectContaining({ code: "total_exposure_unknown", status: "unknown" }));
    failReads.clear();
    const precision = await service.preflight("owner", "agent", { orders: [{ ...order, size: "0.003001" }] }, a.handle);
    expect(precision.status).toBe("blocked");
    expect(sends).toBe(0);
  });
  it("revalidates policy changes after preflight and retains completed replay provenance", async () => {
    const a = await authority();
    await enabled({ maxOrderNotional: "1000" });
    const input = { request_id: "preflight-policy-change", orders: [protectedOrder] };
    const before = await service.preflight("owner", "agent", { orders: input.orders }, a.handle);
    expect(before.status).toBe("pass");
    await enabled({ maxOrderNotional: "50" });
    await expect(service.submit("owner", "agent", input, undefined, a.handle)).rejects.toMatchObject({ phase: "host_pre_send", code: "host_policy_blocked" });
    expect(await service.store.request("agent", input.request_id)).toBeUndefined();
    await enabled({ maxOrderNotional: "1000" });
    const result = await service.submit("owner", "agent", input, undefined, a.handle);
    const auditBefore = await auditEvents("host_validation");
    expect(auditBefore.length).toBeGreaterThan(0);
    expect(JSON.stringify(auditBefore)).toContain(before.planFingerprint!);
    await enabled({ tradingEnabled: false, maxOrderNotional: "1" });
    expect(await service.submit("owner", "agent", input, undefined, a.handle)).toEqual(result);
    expect(await auditEvents("host_validation")).toEqual(auditBefore);
    expect(sends).toBe(1);
  });
  it("rejects a policy change during delayed valuation and at the submission-intent boundary", async () => {
    const a = await authority();
    await enabled({ maxOrderNotional: "1000" });
    onMids = async () => { onMids = undefined; await enabled({ tradingEnabled: false, maxOrderNotional: "50" }); };
    await expect(service.submit("owner", "agent", { request_id: "changed-during-valuation", orders: [protectedOrder] }, undefined, a.handle)).rejects.toMatchObject({ phase: "host_pre_send", report: { status: "unknown", checks: expect.arrayContaining([expect.objectContaining({ code: "policy_changed_during_validation" })]) } });
    expect(await service.store.request("agent", "changed-during-valuation")).toBeUndefined();
    await enabled({ maxOrderNotional: "1000" });
    const begin = service.store.begin.bind(service.store);
    vi.spyOn(service.store, "begin").mockImplementationOnce(async (...args) => {
      await enabled({ tradingEnabled: false });
      return begin(...args);
    });
    await expect(service.submit("owner", "agent", { request_id: "changed-before-intent", orders: [protectedOrder] }, undefined, a.handle)).rejects.toMatchObject({ phase: "host_pre_send", report: { status: "unknown", checks: expect.arrayContaining([expect.objectContaining({ code: "policy_changed_before_send" })]) } });
    expect({ total: (await auditEvents("submission_intent")).length }).toEqual({ total: 0 });
    expect(sends).toBe(0);
  });
  it("distinguishes unlimited, missing, malformed and failed policy reads during preflight", async () => {
    const a = await authority();
    await enabled();
    const unlimited = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(unlimited.status).toBe("pass");
    expect(unlimited.hostRisk.maxOrderNotional).toMatchObject({ status: "unlimited", value: null });
    await f.db.documents(async (tx) => { (await tx.doc(RiskSettingsDocument, "agent", null)).value = null; });
    const missing = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(missing.status).toBe("blocked");
    expect(missing.hostRisk.tradingEnabled.value).toBe(false);
    expect(missing.hostRisk.maxOrderNotional).toMatchObject({ status: "unknown", value: null });
    await enabled();
    await f.db.documents(async (tx) => { (await tx.doc(RiskSettingsDocument, "agent", null)).value!.maxOrderNotional = ""; });
    const malformed = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(malformed.status).toBe("unknown");
    expect(malformed.hostRisk.status).toBe("malformed");
    expect(malformed.policyRevision).toBeNull();
    vi.spyOn(RiskSettingsService.prototype, "observe").mockImplementation((agentId) => observeHostRisk(agentId, async () => { throw new Error("Fixture settings read failed"); }));
    const failed = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(failed.status).toBe("unknown");
    expect(failed.hostRisk.status).toBe("read_failed");
    expect(sends).toBe(0);
  });
  it("supports read-only planning without submit permission and blocks oversized protected drafts", async () => {
    const analyst = (await f.db.documents(async (tx) => (await readSubagentDefinitions(tx, "agent")).find((r) => r.id === "analyst")))!;
    const a = await authority(analyst, 1);
    btcMid = "76096";
    await enabled({ maxOrderNotional: "500" });
    const draft = await service.plan("owner", "agent", { instrument: "BTC", side: "buy", entry_style: "limit", limit_price: "76096", size: "0.01", take_profit_price: "80000", stop_loss_price: "70000" }, a.handle);
    expect(draft.hostPreflight.status).toBe("blocked");
    expect(draft.orders[0]!.size).toBe("0.01");
    expect(draft.hostPreflight.policyRevision).not.toBeNull();
    expect(sends).toBe(0);
  });
  it("retains uncertain-outcome behavior and request-ID deduplication", async () => {
    await enabled();
    const a = await authority();
    const input = { request_id: "unknown", orders: [protectedOrder] };
    failTransport = true;
    expect((await service.submit("owner", "agent", input, undefined, a.handle)).uncertain).toBe(true);
    const preflight = await service.preflight("owner", "agent", { orders: [protectedOrder] }, a.handle);
    expect(preflight.status).toBe("unknown");
    expect(preflight.checks).toContainEqual(expect.objectContaining({ code: "submission_outcome_unknown", status: "unknown" }));
    expect(await f.db.documents(async (tx) => ({ total: (await tx.doc(OrderIndex)).requests.length }))).toEqual({ total: 1 });
    now += 900001;
    expect((await service.submit("owner", "agent", input, undefined, a.handle)).uncertain).toBe(true);
    await expect(service.submit("owner", "agent", { ...input, request_id: "blind-retry" }, undefined, a.handle)).rejects.toThrow("unknown outcome");
    expect(sends).toBe(1);
  });
});