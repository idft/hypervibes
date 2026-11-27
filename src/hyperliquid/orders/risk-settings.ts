import { copyDocumentValue } from "../../db/document-value.js";
import { RiskSettingsDocument } from "../../db/risk-schema.js";
import { getAgent } from "../../db/agent-schema.js";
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

/** Shared document reader. A failed read never means unlimited. */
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
    if (typeof row.tradingEnabled !== "boolean") return result;
    if (row.allowedInstruments !== null && !Array.isArray(row.allowedInstruments)) return result;
    for (const value of [row.maxOrderNotional, row.maxTotalNotional]) if (value !== null) positiveDecimal(value);
    if (typeof row.updatedAt !== "number" || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0) return result;
    const validated = riskSettingsInput({ tradingEnabled: row.tradingEnabled, allowedInstruments: row.allowedInstruments, maxOrderNotional: row.maxOrderNotional, maxTotalNotional: row.maxTotalNotional });
    const limit = <T extends string | string[]>(value: T | null, interpretation: string) => value === null
      ? { status: "unlimited" as const, value: null, source, interpretation: `Stored null: ${interpretation}` }
      : { status: "configured" as const, value, source, interpretation };
    result.status = "configured";
    result.updatedAt = row.updatedAt;
    // Fixed field ordering; do not hash observedAt or updatedAt. Re-saving identical
    // content preserves the revision. A -> B -> A returns the original revision.
    result.policyRevision = `sha256:${createHash("sha256").update(JSON.stringify(validated)).digest("hex")}`;
    result.interpretation = "Validated authoritative host settings. policyRevision is a SHA-256 content revision, not a monotonic counter. This snapshot is not order approval and is not atomic with venue reads.";
    result.tradingEnabled = { status: "configured", value: validated.tradingEnabled, source, interpretation: "Explicit operator opening-entry enablement; false blocks non-reduce-only entries. Reduce-only exits and protection remain exempt from entry gates." };
    result.allowedInstruments = limit(validated.allowedInstruments, "Allowed main-DEX perpetual instruments; null permits every instrument in this scope.");
    result.maxOrderNotional = limit(validated.maxOrderNotional, "Exact per-opening-order USDC gross notional ceiling: base size × max(current mid, normalized order price). Non-reduce-only closing/reversing orders count in full; reduce-only protection is exempt. This is not collateral, available capacity or recommended sizing; null means no host ceiling.");
    result.maxTotalNotional = limit(validated.maxTotalNotional, "Exact total USDC gross notional ceiling across main-DEX positions, remaining live entries, local pending/unknown entries, recent fills and the proposed batch, with matching venue/local orders deduplicated. Protective reduce-only children do not add opening exposure. This is not collateral, recommended sizing or remaining opening capacity; null means no host ceiling.");
  } catch {
    // Do not expose raw settings, storage errors or partially validated authority.
  }
  return result;
}

export class RiskSettingsService {
  constructor(private readonly db: SharedDatabase, private readonly changed?: (agentId: string) => void) {}
  async get(agentId: string): Promise<RiskSettings> {
    return this.db.documents(async (tx) => {
      const row = (await tx.doc(RiskSettingsDocument, agentId, null)).value;
      return row ? copyDocumentValue({ tradingEnabled: row.tradingEnabled, allowedInstruments: row.allowedInstruments, maxOrderNotional: row.maxOrderNotional, maxTotalNotional: row.maxTotalNotional }) : { tradingEnabled: false, allowedInstruments: null, maxOrderNotional: null, maxTotalNotional: null };
    });
  }
  observe(agentId: string): Promise<HostRisk> {
    return observeHostRisk(agentId, () => this.db.documents(async (tx) => copyDocumentValue((await tx.doc(RiskSettingsDocument, agentId, null)).value ?? undefined)));
  }
  async save(agentId: string, value: unknown): Promise<RiskSettings> {
    const input = riskSettingsInput(value);
    await this.db.documents(async (tx) => {
      const agent = await getAgent(tx, agentId);
      if (!agent) throw new AgentError("Agent not found", 404);
      if (agent.state === "stopping" || agent.state === "stopped") throw new AgentError("Agent is being deleted", 409);
      (await tx.doc(RiskSettingsDocument, agentId, null)).value = { agentId, ...input, updatedAt: Date.now() };
    });
    this.changed?.(agentId);
    return input;
  }
}
