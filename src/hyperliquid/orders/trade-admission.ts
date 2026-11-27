import { copyDocumentValue } from "../../db/document-value.js";
import { OrderStore, orderDocuments } from "./order-store.js";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { InfoClient } from "@nktkas/hyperliquid";
import type { SharedDatabase } from "../../db/shared-database.js";
import type { ExecutionContextService } from "../../agents/execution-context.js";
import type { MemoryActor } from "../../memory/operations.js";
import { assertActiveActor } from "../../memory/operations.js";
import { HyperliquidError } from "../errors.js";
import { RiskSettingsService } from "./risk-settings.js";
import { compare, decimal, notional, notionalAtLeast, positionSize, sumDecimals } from "./order-math.js";
import type { OrderView } from "./order-contracts.js";
import type { PreparedAction } from "./order-store.js";
import { HostPolicyError, type HostPreflight } from "./order-preflight.js";

/** Opaque, process-local authority; no model/API field can deserialize a handle. */
export type OrderExecutionHandle = object;

/** Identity/tool permissions plus risk limits, never strategy or research policy. */
export class TradeAdmissionService {
  private readonly handles = new WeakMap<OrderExecutionHandle, { actor: MemoryActor; tools: string[] }>();
  private readonly risk: RiskSettingsService;
  constructor(private readonly db: SharedDatabase, private readonly execution: ExecutionContextService) {
    this.risk = new RiskSettingsService(db);
  }
  async handle(agentId: string, api: ToolExecutionApi, context: Context): Promise<OrderExecutionHandle> {
    const { actor, config } = await this.execution.resolve(agentId, api, context);
    const handle = Object.freeze({});
    this.handles.set(handle, { actor, tools: config.tools });
    return handle;
  }
  private authority(agentId: string, handle?: OrderExecutionHandle) {
    const value = handle && this.handles.get(handle);
    if (!value || value.actor.agentId !== agentId) throw new HyperliquidError("A verified model execution handle is required for model order mutations", 403);
    return value;
  }
  /** Only the trusted handle can supply request provenance, never model arguments. */
  origin(agentId: string, handle: OrderExecutionHandle | undefined, capability: string) {
    const { actor, tools } = this.authority(agentId, handle);
    if (!tools.includes(capability)) throw new HyperliquidError("Order mutation permission not selected", 403);
    return actor;
  }
  /** Read-only planners need identity, not submit_orders permission. */
  planning(agentId: string, handle?: OrderExecutionHandle) { this.authority(agentId, handle); }

  /** Called under the existing per-Agent mutation lock, immediately before each new send. */
  async validate(agentId: string, info: InfoClient, account: string, signal: AbortSignal, actions: PreparedAction[], handle?: OrderExecutionHandle): Promise<HostPreflight> {
    const { actor, tools } = this.authority(agentId, handle);
    if (!tools.includes("submit_orders")) throw new HyperliquidError("Order mutation permission not selected", 403);
    await this.db.documents((tx) => assertActiveActor(tx, actor));
    const report = await this.preflight(agentId, info, account, signal, actions, handle);
    if (report.status !== "pass") throw new HostPolicyError(report);
    if (report.orders.some((order) => !order.reduceOnly)) {
      // Venue evidence reads can wait while the operator changes risk settings.
      // Never turn a pass for the old policy into authority for the new policy.
      const current = await this.risk.observe(agentId);
      if (!current.policyRevision || current.policyRevision !== report.policyRevision) {
        report.status = "unknown";
        report.checks.push({ code: "policy_changed_during_validation", status: "unknown", orderIndexes: report.orders.filter((order) => !order.reduceOnly).map((order) => order.orderIndex), message: `Host policy changed or became unavailable during validation (current revision: ${current.policyRevision ?? "unknown"}). Re-evaluate the plan; no order was sent.` });
        throw new HostPolicyError(report);
      }
    }
    return report;
  }

  /** The single policy engine for both read-only observations and submission enforcement. */
  async preflight(agentId: string, info: InfoClient, account: string, signal: AbortSignal, actions: PreparedAction[], handle?: OrderExecutionHandle): Promise<HostPreflight> {
    this.planning(agentId, handle);
    const hostRisk = await this.risk.observe(agentId);
    const report: HostPreflight = {
      status: "pass", observedAt: Date.now(), policyRevision: hostRisk.policyRevision, hostRisk,
      planFingerprint: null, checks: [], orders: [],
      aggregate: { projectedExposure: null, applicableTotalCap: hostRisk.maxTotalNotional },
      sources: [],
      limitations: [
        "Main-DEX perpetual host checks only; not account-wide collateral or capacity approval. Other DEXs, spot, TWAP schedules and strategy/research/protection rules are not checked by this validator.",
        "Non-reduce-only closing/reversing orders count in full, without position netting. Reduce-only orders and attached TP/SL do not add opening exposure. The venue validates reduction quantity and side.",
        "Positions plus remaining live orders and local pending/unknown commitments use gross notional. Local/venue orders deduplicate by CLOID/OID; recent fills can briefly count twice for 30 seconds.",
        "Separate reads are not atomic. Fresh means fetched during this call; timestamps are host UTC epoch milliseconds, not venue timestamps.",
      ],
      warning: "A pass means only the specified checks passed at observation time. It is not trading authority, collateral reservation, recommended sizing, execution assurance, or a substitute for strategy, research and protection checks. Submission revalidates current settings and account state. Never silently resize, split, reprice or retry a blocked plan.",
    };
    const check = (code: string, status: HostPreflight["status"], message: string, orderIndexes: number[] = []) => {
      report.checks.push({ code, status, message, orderIndexes });
    };
    const read = async <T>(source: string, run: () => Promise<T>): Promise<T> => {
      const entry: HostPreflight["sources"][number] = { source, requestedAt: Date.now(), observedAt: null, fresh: false, venueTimestamp: null };
      report.sources.push(entry);
      const value = await run();
      entry.observedAt = Date.now(); entry.fresh = true;
      return value;
    };
    const entries = actions.flatMap((action, orderIndex) => {
      const parent = action.items[0];
      if (parent) report.orders.push({ orderIndex, symbol: parent.symbol, reduceOnly: parent.reduceOnly, openingNotional: parent.reduceOnly ? "0" : null, valuationPrice: parent.price, applicableOrderCap: hostRisk.maxOrderNotional });
      return action.items.filter((view) => !view.reduceOnly).map((view) => ({ view, orderIndex }));
    });
    const indexes = entries.map((entry) => entry.orderIndex);
    // Preserve the existing reduction exemption, including while entries are disabled.
    if (!entries.length) {
      check("reduce_only_exempt", "pass", "No opening entries. Host entry gates do not prevent reduce-only protection or exits.");
      report.aggregate.projectedExposure = null;
      report.limitations.push("Aggregate exposure was not evaluated because this plan contains no opening entries.");
      return report;
    }
    if (hostRisk.tradingEnabled.status === "unknown") check("trading_enabled_unknown", "unknown", "Current trading enablement is unavailable.", indexes);
    else if (!hostRisk.tradingEnabled.value) check("trading_disabled", "blocked", "Trading is disabled in this Agent's risk settings. Enable trading in the Agent's risk settings before opening exposure; enabling a worker does not bypass this shared gate.", indexes);
    else check("trading_enabled", "pass", "Trading is enabled for this Agent.");
    if (hostRisk.allowedInstruments.status === "unknown") check("allowed_instruments_unknown", "unknown", "Current allowed instruments are unavailable.", indexes);
    for (const key of ["maxOrderNotional", "maxTotalNotional"] as const) {
      if (hostRisk[key].status === "unknown") check(`${key}_unknown`, "unknown", `Current ${key} is unavailable; missing settings are not unlimited.`, indexes);
    }
    let mids: Record<string, string> = {};
    const needsMids = hostRisk.maxOrderNotional.status === "configured" || hostRisk.maxTotalNotional.status === "configured";
    if (needsMids) {
      try { mids = await read("Hyperliquid allMids main DEX", () => info.allMids({ dex: "" }, signal)); }
      catch { check("market_quotes_unknown", "unknown", "Current market quotes are unavailable for host notional valuation.", indexes); }
    }
    const quote = (coin: string) => {
      const value = mids[coin];
      if (typeof value !== "string") throw new HyperliquidError(`Current market quote for ${coin} unavailable`, 503);
      decimal(value);
      return value;
    };
    for (const { view: entry, orderIndex } of entries) {
      if (hostRisk.allowedInstruments.status === "configured" && !hostRisk.allowedInstruments.value?.includes(entry.symbol)) check("instrument_not_allowed", "blocked", `Instrument ${entry.symbol} is not in this Agent's allowed instruments`, [orderIndex]);
      try {
        if (!entry.size || !entry.price) throw new Error("Prepared entry size/price unavailable");
        if (!notionalAtLeast(entry.size, entry.price, "10")) check("below_minimum_notional", "blocked", "Opening notional is below the $10 venue minimum; never silently increase size", [orderIndex]);
        const valuation = needsMids ? higher(quote(entry.symbol), entry.price) : entry.price;
        const amount = notional(entry.size, valuation);
        const item = report.orders.find((order) => order.orderIndex === orderIndex)!;
        item.openingNotional = amount; item.valuationPrice = valuation;
        if (hostRisk.maxOrderNotional.status === "configured" && hostRisk.maxOrderNotional.value && compare(amount, hostRisk.maxOrderNotional.value) > 0) check("max_order_notional_exceeded", "blocked", "Opening notional exceeds the configured maximum order notional", [orderIndex]);
        else if (hostRisk.maxOrderNotional.status !== "unknown") check("order_notional", "pass", "Order is within the configured per-order cap, or that cap is intentionally unlimited.", [orderIndex]);
      } catch { check("order_valuation_unknown", "unknown", `Prepared size/price or current market quote for ${entry.symbol} is unavailable or malformed.`, [orderIndex]); }
    }
    report.limitations.push(needsMids
      ? "Opening and pending orders use size × max(current mid, prepared/limit price); positions use absolute size × current mid. Market entries use the normalized guarded IOC price. No upward quantity rounding."
      : "Both monetary caps are uncapped or unavailable. Per-order indication uses the prepared price only; aggregate exposure is not evaluated without a configured total cap.");

    // Preserve the existing unknown-outcome entry gate independently of total caps.
    try {
      const uncertain = await read("local unresolved exchange requests", () => new OrderStore(this.db).hasUncertain(account));
      if (uncertain) check("submission_outcome_unknown", "unknown", "An earlier command has an unknown outcome on this account. Reconcile it before adding exposure; do not retry with a new request_id.", indexes);
    } catch { check("pending_outcomes_unknown", "unknown", "Local unknown-outcome coverage is unavailable.", indexes); }

    if (hostRisk.maxTotalNotional.status === "configured" && hostRisk.maxTotalNotional.value) {
      try {
        const [state, live, local] = await Promise.all([
          read("Hyperliquid clearinghouseState main DEX", () => info.clearinghouseState({ user: account as `0x${string}`, dex: "" }, signal)),
          read("Hyperliquid frontendOpenOrders main DEX", () => info.frontendOpenOrders({ user: account as `0x${string}`, dex: "" }, signal)),
          read("local pending/unknown entries and recent fills", () => this.db.documents(async (tx) => {
            const excluded = new Set(actions.flatMap((action) => action.items.map((item) => item.id)));
            return copyDocumentValue((await orderDocuments(tx, account)).filter((d) => d.request?.agentId === agentId && d.request.account === account && d.request.kind === "submit").flatMap((d) => d.items.filter((i) => {
              if (excluded.has(i.id)) return false;
              const view = JSON.parse(i.view) as OrderView;
              return !view.reduceOnly && (d.actions.some((a) => a.id === i.actionId && ["prepared", "submitting", "unknown"].includes(a.state)) || i.active === 1 || view.orderStatus === "filled" && i.updatedAt > Date.now() - 30000);
            })).slice(0,1001));
          })),
        ]);
        if (!Array.isArray(state.assetPositions) || !Array.isArray(live)) throw new Error("Current exposure data unavailable");
        if (local.length > 1000) {
          check("pending_inspection_budget_exceeded", "blocked", "Pending exposure exceeds the risk inspection budget", indexes);
        } else {
          const amounts = state.assetPositions.flatMap(({ position }) => {
            const exposure = positionSize(position.szi);
            return exposure.side === "flat" ? [] : [notional(exposure.size, quote(position.coin))];
          });
          const pending = entries.map((entry) => entry.view);
          const cloids = new Set<string>(), oids = new Set<string>();
          for (const order of live) {
            if (order.reduceOnly) continue;
            if (order.cloid) cloids.add(order.cloid);
            oids.add(String(order.oid));
            amounts.push(notional(order.sz, higher(quote(order.coin), order.limitPx)));
          }
          for (const { view } of local) {
            const order = JSON.parse(view) as OrderView;
            if (order.cloid && cloids.has(order.cloid) || order.exchangeOid && oids.has(order.exchangeOid)) continue;
            pending.push(order);
          }
          for (const order of pending) {
            if (!order.size || !order.price) throw new Error("Pending exposure size/price unavailable");
            amounts.push(notional(order.size, higher(quote(order.symbol), order.price)));
          }
          const total = sumDecimals(amounts);
          report.aggregate.projectedExposure = total;
          check("total_notional", compare(total, hostRisk.maxTotalNotional.value) > 0 ? "blocked" : "pass", compare(total, hostRisk.maxTotalNotional.value) > 0
            ? "Projected total open notional (positions plus pending entries) exceeds the configured maximum total notional"
            : "Projected gross exposure is within the configured maximum total notional", indexes);
        }
      } catch { check("total_exposure_unknown", "unknown", "Positions, remaining live orders, local commitments or required valuation quotes are unavailable or malformed; projected total exposure is unknown.", indexes); }
    } else {
      report.limitations.push("Aggregate exposure was not evaluated because no known numeric total cap applies. A null projectedExposure is not zero exposure.");
    }
    report.status = report.checks.some((item) => item.status === "blocked") ? "blocked" : report.checks.some((item) => item.status === "unknown") ? "unknown" : "pass";
    report.observedAt = Date.now();
    return report;
  }
}
function higher(a: string, b: string): string { return compare(a, b) >= 0 ? a : b; }
