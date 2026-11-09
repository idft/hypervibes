import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { canonical } from "../../canonical.js";
import { HyperliquidError } from "../errors.js";
import { Decimal, OrderInputSchema, type OrderInput } from "./order-contracts.js";
import { HostRiskSchema } from "./host-risk.js";

const nullableDecimal = Type.Union([Decimal, Type.Null()]);
const status = Type.Union([Type.Literal("pass"), Type.Literal("blocked"), Type.Literal("unknown")]);
export const HostPreflightSchema = Type.Object({
  status, observedAt: Type.Integer(), policyRevision: Type.Union([Type.String(), Type.Null()]),
  planFingerprint: Type.Union([Type.String(), Type.Null()]),
  normalizedOrders: Type.Optional(Type.Array(OrderInputSchema, { maxItems: 20 })),
  hostRisk: HostRiskSchema,
  checks: Type.Array(Type.Object({ code: Type.String(), status, orderIndexes: Type.Array(Type.Integer()), message: Type.String() })),
  orders: Type.Array(Type.Object({
    orderIndex: Type.Integer(), symbol: Type.String(), reduceOnly: Type.Boolean(),
    openingNotional: nullableDecimal, valuationPrice: nullableDecimal,
    applicableOrderCap: HostRiskSchema.properties.maxOrderNotional,
  })),
  aggregate: Type.Object({ projectedExposure: nullableDecimal, applicableTotalCap: HostRiskSchema.properties.maxTotalNotional }),
  sources: Type.Array(Type.Object({ source: Type.String(), requestedAt: Type.Integer(), observedAt: Type.Union([Type.Integer(), Type.Null()]), fresh: Type.Boolean(), venueTimestamp: Type.Null() })),
  limitations: Type.Array(Type.String()), warning: Type.String(),
});
export type HostPreflight = Static<typeof HostPreflightSchema>;

/** Identifies exact supplied orders, not authority or an execution token. */
export function preflightFingerprint(orders: OrderInput[]): string {
  return `sha256:${createHash("sha256").update(canonical(orders)).digest("hex")}`;
}

/** A rejection before a trading endpoint was called, never an exchange outcome. */
export class HostPolicyError extends HyperliquidError {
  readonly phase = "host_pre_send";
  readonly code: "host_policy_blocked" | "host_policy_unknown";
  constructor(readonly report: HostPreflight) {
    super(report.checks.find((check) => check.status === report.status)?.message ?? "Host policy validation unavailable", report.status === "unknown" ? 503 : 409);
    this.code = report.status === "unknown" ? "host_policy_unknown" : "host_policy_blocked";
  }
}
