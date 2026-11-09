import { createHash } from "node:crypto";
import { AgentError } from "../../agents/agent-input.js";
import type { SharedDatabase } from "../../db/shared-database.js";
import { instrument } from "../../memory/memory-contracts.js";
import { array, fields, object, positiveDecimal, unique } from "../../memory/validation.js";
import type { HostRisk } from "./host-risk.js";
export { HostRiskSchema, type HostRisk } from "./host-risk.js";

/**
 * Per-agent risk management: the ONLY application-enforced trading rules.
 * All other trading behavior (strategy, sizing guidance, TP/SL levels, layering)
 * lives in worker instructions and insights. Missing settings = trading disabled.
 */
export interface RiskSettings {
  tradingEnabled: boolean;
  /** null = every main-DEX perpetual instrument allowed. */
  allowedInstruments: string[] | null;
  /** Exact USDC decimal strings; null = uncapped. */
  maxOrderNotional: string | null;
  maxTotalNotional: string | null;
}

/** Operator-supplied settings are validated here; models never write them. */
export function riskSettingsInput(value: unknown): RiskSettings {
  const row = fields(object(value), ["tradingEnabled", "allowedInstruments", "maxOrderNotional", "maxTotalNotional"]);
  if (typeof row.tradingEnabled !== "boolean") throw new AgentError("Invalid trading enablement");
  const allowed = row.allowedInstruments == null ? null : unique(array(row.allowedInstruments, 50, instrument));
  if (allowed && !allowed.length) throw new AgentError("Select at least one allowed instrument, or clear the list for no limit");
  const notional = (candidate: unknown) => candidate == null || candidate === "" ? null : positiveDecimal(candidate);
  return { tradingEnabled: row.tradingEnabled, allowedInstruments: allowed, maxOrderNotional: notional(row.maxOrderNotional), maxTotalNotional: notional(row.maxTotalNotional) };
}

const columns = "trading_enabled,allowed_instruments,max_order_notional,max_total_notional";
function settings(row: { trading_enabled: number; allowed_instruments: string | null; max_order_notional: string | null; max_total_notional: string | null } | undefined): RiskSettings {
  return row ? { tradingEnabled: row.trading_enabled === 1, allowedInstruments: row.allowed_instruments == null ? null : JSON.parse(row.allowed_instruments) as string[], maxOrderNotional: row.max_order_notional, maxTotalNotional: row.max_total_notional }
    : { tradingEnabled: false, allowedInstruments: null, maxOrderNotional: null, maxTotalNotional: null };
}

/** Shared raw-row reader for both SQL facades. A failed read never means unlimited. */
export async function observeHostRisk(agentId: string, read: () => Promise<unknown>): Promise<HostRisk> {
  const source = "hv_risk_settings" as const;
  const unknown = (interpretation: string) => ({ status: "unknown" as const, value: null, source, interpretation });
  const result: HostRisk = {
    agentId, status: "read_failed", observedAt: Date.now(), updatedAt: null, source,
    policyRevision: null, revisionKind: "content-sha256",
    interpretation: "The settings read failed. Policy is unknown; this observation does not authorize trading.",
    tradingEnabled: unknown("Trading enablement is unknown."),
    allowedInstruments: unknown("The allowed instrument policy is unknown, not unlimited."),
    maxOrderNotional: unknown("The per-order USDC notional limit is unknown, not unlimited."),
    maxTotalNotional: unknown("The total USDC notional limit is unknown, not unlimited."),
  };
  let raw: unknown;
  try { raw = await read(); }
  catch { result.observedAt = Date.now(); return result; }
  result.observedAt = Date.now();
  if (raw === undefined) {
    result.status = "missing";
    result.interpretation = "No settings row exists. Trading is disabled by default; missing limits are unknown, not unlimited.";
    result.tradingEnabled = { status: "configured", value: false, source: "host default: missing settings", interpretation: "No settings row exists. The host disables trading by default, not by an explicit saved setting." };
    return result;
  }
  result.status = "malformed";
  result.interpretation = "Stored settings are malformed. Policy is unknown; this observation does not authorize trading.";
  try {
    const row = object(raw);
    // Validate the stored representation before the permissive operator-input parser.
    // In particular, absent fields, empty strings and JSON null are not stored SQL NULL.
    if (row.trading_enabled !== 0 && row.trading_enabled !== 1) return result;
    if (row.allowed_instruments !== null && typeof row.allowed_instruments !== "string") return result;
    const allowed: unknown = row.allowed_instruments === null ? null : JSON.parse(row.allowed_instruments as string);
    if (row.allowed_instruments !== null && !Array.isArray(allowed)) return result;
    for (const value of [row.max_order_notional, row.max_total_notional]) {
      if (value !== null) positiveDecimal(value);
    }
    if (typeof row.updated_at !== "number" || !Number.isSafeInteger(row.updated_at) || row.updated_at < 0) return result;
    const validated = riskSettingsInput({
      tradingEnabled: row.trading_enabled === 1, allowedInstruments: allowed,
      maxOrderNotional: row.max_order_notional, maxTotalNotional: row.max_total_notional,
    });
    const limit = <T extends string | string[]>(value: T | null, interpretation: string) => value === null
      ? { status: "unlimited" as const, value: null, source, interpretation: `Stored SQL NULL: ${interpretation}` }
      : { status: "configured" as const, value, source, interpretation };
    result.status = "configured";
    result.updatedAt = row.updated_at;
    // Fixed field ordering; do not hash observedAt or updatedAt. Re-saving identical
    // content preserves the revision. A -> B -> A returns the original revision.
    result.policyRevision = `sha256:${createHash("sha256").update(JSON.stringify(validated)).digest("hex")}`;
    result.interpretation = "Validated authoritative host settings. policyRevision is a SHA-256 content revision, not a monotonic counter. This snapshot is not order approval and is not atomic with venue reads.";
    result.tradingEnabled = { status: "configured", value: validated.tradingEnabled, source, interpretation: "Explicit operator opening-entry enablement; false blocks non-reduce-only entries. Reduce-only exits and protection remain exempt from entry gates." };
    result.allowedInstruments = limit(validated.allowedInstruments, "Allowed main-DEX perpetual instruments; null permits every instrument in this scope.");
    result.maxOrderNotional = limit(validated.maxOrderNotional, "Exact per-opening-order USDC gross notional ceiling: base size × max(current mid, normalized order price). Non-reduce-only closing/reversing orders count in full; reduce-only protection is exempt. This is not collateral, available capacity or recommended sizing; null means no host ceiling.");
    result.maxTotalNotional = limit(validated.maxTotalNotional, "Exact total USDC gross notional ceiling across main-DEX positions, remaining live entries, local pending/unknown entries, recent fills and the proposed batch, with matching venue/local orders deduplicated. Protective reduce-only children do not add opening exposure. This is not collateral, recommended sizing or remaining opening capacity; null means no host ceiling.");
  } catch {
    // Do not expose raw settings, SQL errors or partially validated authority.
  }
  return result;
}

export class RiskSettingsService {
  constructor(private readonly db: SharedDatabase, private readonly changed?: (agentId: string) => void) {}
  async get(agentId: string): Promise<RiskSettings> {
    return settings(await this.db.get(`SELECT ${columns} FROM hv_risk_settings WHERE agent_id=?`, agentId));
  }
  async observe(agentId: string): Promise<HostRisk> {
    return observeHostRisk(agentId, () => this.db.get(`SELECT ${columns},updated_at FROM hv_risk_settings WHERE agent_id=?`, agentId));
  }
  async save(agentId: string, value: unknown): Promise<RiskSettings> {
    const input = riskSettingsInput(value), now = Date.now();
    const saved = settings(await this.db.transaction(async (tx) => {
      const agent = await tx.get<{ state: string }>("SELECT state FROM hv_agents WHERE id=?", agentId);
      if (!agent) throw new AgentError("Agent not found", 404);
      if (agent.state === "stopping" || agent.state === "stopped") throw new AgentError("Agent is being deleted", 409);
      await tx.run("INSERT INTO hv_risk_settings(agent_id,trading_enabled,allowed_instruments,max_order_notional,max_total_notional,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET trading_enabled=excluded.trading_enabled,allowed_instruments=excluded.allowed_instruments,max_order_notional=excluded.max_order_notional,max_total_notional=excluded.max_total_notional,updated_at=excluded.updated_at", agentId, input.tradingEnabled ? 1 : 0, input.allowedInstruments && JSON.stringify(input.allowedInstruments), input.maxOrderNotional, input.maxTotalNotional, now);
      return await tx.get(`SELECT ${columns} FROM hv_risk_settings WHERE agent_id=?`, agentId);
    }));
    this.changed?.(agentId);
    return saved;
  }
}