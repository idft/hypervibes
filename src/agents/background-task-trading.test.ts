import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime, type AppRuntime } from "../runtime.js";
import { testConfig } from "../test-config.js";
import { seedUsers } from "./document-test-fixtures.js";
import { orderDocuments } from "../hyperliquid/orders/order-store.js";
import { readSubagentDefinitions, readSubagentRuns, readWorkerRequests } from "./subagent-documents.js";
import { memoryDocuments } from "../memory/documents.js";
import { runContextDocuments, runContextKey } from "../db/execution-schema.js";
import type { MemoryActor } from "../memory/operations.js";
import type { OrderInput } from "../hyperliquid/orders/order-contracts.js";
import type { SubagentInput } from "./subagent-input.js";

const address = `0x${"a".repeat(40)}` as const;
const userTexts = (messages: Message[]) => messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""));
function result(messages: Message[], tool: string) {
  const message = messages.find((message) => message.role === "toolResult" && message.toolName === tool);
  return message?.role === "toolResult" ? { error: message.isError, text: message.content.filter((part) => part.type === "text").map((part) => part.text).join("") } : null;
}
const settings: SubagentInput = { name: "Trader", description: "Independent instrument execution", instructions: "Preserve the operator's exact size and shared cap. Use preflight, stable order IDs and direct decision records. Do not repeat blocked or uncertain submissions.", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: ["start_background_task", "stop_background_task", "preflight_orders", "submit_orders", "record_trade_decision"], enabled: true, delegatable: true, persistent: false, schedule: "", delaySeconds: 1, completion: "save", timeoutSeconds: 900 };
const orders: Record<string, OrderInput> = {
  BTC: { symbol: "BTC", side: "buy", order_type: "limit", size: "0.001", price: "100000", take_profits: [{ trigger_price: "110000", size: "0.001" }], stop_losses: [{ trigger_price: "90000", size: "0.001" }] },
  ETH: { symbol: "ETH", side: "buy", order_type: "limit", size: "0.05", price: "2000", take_profits: [{ trigger_price: "2200", size: "0.05" }], stop_losses: [{ trigger_price: "1800", size: "0.05" }] },
};

describe("background child orders use shared live admission", () => {
  let directory: string, runtime: AppRuntime, agentId: string, sends: number;
  let faux: ReturnType<typeof fauxProvider>;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-background-orders-"));
    faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider); sends = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { type?: string; action?: { orders?: unknown[] } };
      if (body.action) {
        sends++;
        return Response.json({ status: "ok", response: { type: "order", data: { statuses: (body.action.orders ?? []).map((_, index) => index ? "waitingForFill" : { filled: { oid: 123, totalSz: "0.001", avgPx: "100000" } }) } } });
      }
      if (body.type === "meta") return Response.json({ universe: [{ name: "BTC", szDecimals: 5 }, { name: "ETH", szDecimals: 4 }] });
      if (body.type === "allMids") return Response.json({ BTC: "100000", ETH: "2000" });
      if (body.type === "clearinghouseState") return Response.json({ marginSummary: { accountValue: "1000" }, assetPositions: [] });
      if (body.type === "spotClearinghouseState") return Response.json({ balances: [] });
      if (body.type === "frontendOpenOrders") return Response.json([]);
      if (body.type === "orderStatus") return Response.json({ status: "unknownOid" });
      throw new Error(`Unexpected fixture request ${body.type}`);
    }));
    runtime = await createRuntime(testConfig({ APP_SQLITE_PATH: join(directory, "app.sqlite") }), { models, model: { provider: "faux", modelId: "faux-1" }, accountFeedFactory: () => ({ close: async () => {} }), journalFeedFactory: () => ({ close: async () => {} }), journalHistoryFetcher: async () => [] });
    // Only the exchange credential boundary is mocked. All admission, execution identity,
    // order tools, persistence and shared mutation serialization remain real.
    vi.spyOn(runtime.hyperliquid, "agentTradingAccount").mockResolvedValue(address);
    vi.spyOn(runtime.hyperliquid, "orderAuthority").mockResolvedValue({ account: address, privateKey: `0x${"12".repeat(32)}`, builder: { b: `0x${"ef".repeat(20)}`, f: 10 } });
    await seedUsers(runtime.database);
    agentId = (await runtime.agents.create("owner", "Desk", randomUUID(), address)).id;
    await runtime.agents.risk.save(agentId, { tradingEnabled: true, allowedInstruments: ["BTC", "ETH"], maxOrderNotional: "100", maxTotalNotional: "150" });
    runtime.start(); await runtime.agents.subagents.tick();
  });
  afterEach(async () => { await runtime.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

  it("attributes each decision and order to the exact child, while the shared total cap blocks the later instrument", async () => {
    const worker = await runtime.agents.subagents.create("owner", agentId, settings, randomUUID());
    const resolves = vi.spyOn(runtime.agents.execution, "resolve");
    const preflights = new Map<string, string>(), submissions = new Map<string, { error: boolean | undefined; text: string }>();
    let release!: () => void;
    const bothPreflighted = new Promise<void>((resolve) => { release = resolve; });
    const respond: FauxResponseFactory = async (request, options) => {
      const assignment = userTexts(request.messages)[0] ?? "";
      const instrument = ["BTC", "ETH"].find((symbol) => assignment.startsWith(`CHILD ${symbol}:`));
      if (!instrument) {
        if (userTexts(request.messages).some((text) => text.startsWith("[Background task outcomes"))) return fauxAssistantMessage("One instrument submitted. The shared total cap blocked the other. No duplicate orders or retries.");
        return result(request.messages, "start_background_task") ? fauxAssistantMessage("Yield for child outcomes") : fauxAssistantMessage(["BTC", "ETH"].map((symbol) => fauxToolCall("start_background_task", { label: symbol, instrument: symbol, task: `CHILD ${symbol}: buy exactly ${orders[symbol]!.size} ${symbol} with the given TP/SL only if live shared caps permit it. Use the configured prices and preserve a globally unique stable request ID.` })), { stopReason: "toolUse" });
      }
      const decision = result(request.messages, "record_trade_decision");
      if (!decision) return fauxAssistantMessage(fauxToolCall("record_trade_decision", { topic: "entry", instrument, summary: `${instrument} exact-size entry evaluation`, content: "The assigned instrument is evaluated independently. Shared live host caps can block submission. This decision does not claim a fill.", payload: { version: 1, action: "enter", direction: "long", reason: "Explicit assigned size, subject to live shared limits", researchRefs: [], plan: "Attached TP and SL at the assigned prices" } }), { stopReason: "toolUse" });
      const preflight = result(request.messages, "preflight_orders");
      if (!preflight) return fauxAssistantMessage(fauxToolCall("preflight_orders", { orders: [orders[instrument]!] }), { stopReason: "toolUse" });
      const submission = result(request.messages, "submit_orders");
      if (submission) { submissions.set(instrument, submission); return fauxAssistantMessage(submission.error ? `${instrument}: host policy blocked; no exchange order sent` : `${instrument}: receipt recorded; inspect protection before claiming coverage`); }
      preflights.set(instrument, preflight.text);
      if (preflights.size === 2) release();
      // Both advisory reports pass before either child submits. A preflight does not reserve exposure.
      if (!options?.signal?.aborted) {
        let abort!: () => void;
        const cancelled = new Promise<void>((resolve) => { abort = resolve; options?.signal?.addEventListener("abort", abort, { once: true }); });
        try { await Promise.race([bothPreflighted, cancelled]); } finally { options?.signal?.removeEventListener("abort", abort); }
      }
      const system = request.messages.filter((message) => message.role === "system").map((message) => JSON.stringify(message)).join("\n");
      const runId = /Your run ID is ([a-f0-9-]+);/.exec(system)?.[1];
      if (!runId) throw new Error("Child role guidance must identify the exact application run");
      const memory = JSON.parse(decision.text) as { ref: string };
      return fauxAssistantMessage(fauxToolCall("submit_orders", { request_id: `${runId}-entry`, decision_ref: memory.ref, orders: [orders[instrument]!] }), { stopReason: "toolUse" });
    };
    faux.setResponses(Array.from({ length: 100 }, () => respond));
    const parent = await runtime.agents.subagents.run("owner", agentId, worker.id, "PARENT: independently buy exactly 0.001 BTC at 100000 with TP 110000/SL 90000, and 0.05 ETH at 2000 with TP 2200/SL 1800. The live shared maximum total notional is 150 USD. Never increase size or bypass this cap.", randomUUID());
    await vi.waitFor(async () => expect((await runtime.agents.subagents.internalRun(agentId, parent.id)).status).toBe("completed"), { timeout: 15000 });
    const children = await runtime.agents.subagents.childRuns(agentId, parent.id);
    expect(children).toHaveLength(2);
    expect(preflights.size).toBe(2);
    for (const report of preflights.values()) expect(JSON.parse(report)).toMatchObject({ status: "pass" });
    expect(submissions.size).toBe(2);
    expect([...submissions.values()].filter((submission) => submission.error), JSON.stringify([...submissions])).toHaveLength(1);
    expect([...submissions.values()].find((submission) => submission.error)?.text).toContain("host_policy_blocked");
    expect(sends).toBe(1);
    const memories = (await runtime.agents.execution.memories.list(agentId)).items;
    expect(memories).toHaveLength(2);
    expect(new Set(memories.map((memory) => memory.sourceRunId))).toEqual(new Set(children.map((child) => child.id)));
    for (const memory of memories) {
      const child = children.find((child) => child.id === memory.sourceRunId)!;
      expect(await runtime.agents.execution.memories.get(agentId, memory.ref)).toMatchObject({ producerSubagentId: worker.id, sourceRunId: child.id, conversationId: child.conversationId });
    }
    const origins = await runtime.database.documents(async (tx) => (await orderDocuments(tx)).filter((doc) => doc.provenance?.agentId === agentId && doc.request).map((doc) => ({ source_run_id: doc.provenance!.sourceRunId, conversation_id: doc.provenance!.conversationId, producer_subagent_id: doc.provenance!.producerSubagentId, request_key: doc.request!.requestKey, decision_ref: (JSON.parse(doc.request!.input) as { decision_ref: string }).decision_ref })));
    expect(origins).toHaveLength(1);
    const origin = origins[0]!, submittedChild = children.find((child) => child.id === origin.source_run_id)!;
    expect(origin).toMatchObject({ source_run_id: submittedChild.id, producer_subagent_id: worker.id, conversation_id: submittedChild.conversationId, request_key: `${submittedChild.id}-entry` });
    expect(memories.find((memory) => memory.sourceRunId === submittedChild.id)?.ref).toBe(origin.decision_ref);
    const finishedParent = await runtime.agents.subagents.internalRun(agentId, parent.id);
    expect(finishedParent.conversationId).not.toBeNull();
    expect(children.every((child) => child.conversationId !== null)).toBe(true);
    expect(new Set([finishedParent.conversationId, ...children.map((child) => child.conversationId)]).size).toBe(3);
    for (const child of children) expect(child).toMatchObject({ status: "completed", subagentId: worker.id, parentRunId: parent.id });
    const resolved = await Promise.all(resolves.mock.results.filter((call) => call.type === "return").map((call) => call.value as Promise<{ actor: MemoryActor }>));
    const childActor = resolved.find(({ actor }) => actor.runId === children[0]!.id)!.actor;
    await expect(runtime.agents.subagents.delegate(agentId, worker.id, "Attempt onward delegation", "child-bypass", undefined, "evaluation", childActor)).rejects.toThrow("cannot delegate onward");
    await expect(runtime.agents.subagents.delegate(agentId, worker.id, "Manufactured operator request", "child-operator-bypass", undefined, "operator_trade", childActor)).rejects.toThrow("Only the orchestrator");
    await runtime.agents.delete("owner", agentId);
    await runtime.database.documents(async (tx) => {
      expect(await readSubagentDefinitions(tx, agentId)).toEqual([]);
      expect(await readSubagentRuns(tx, agentId)).toEqual([]);
      expect(await readWorkerRequests(tx, agentId)).toEqual([]);
      expect((await tx.doc(memoryDocuments, agentId, null)).publications).toEqual([]);
      expect((await orderDocuments(tx)).filter((doc) => doc.provenance?.agentId === agentId)).toEqual([]);
      for (const run of [parent, ...children]) expect((await tx.doc(runContextDocuments, runContextKey(agentId, run.id), null)).context).toBeNull();
    });
  }, 30000);
});
