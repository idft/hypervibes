import { Type, type Static, type TSchema } from "typebox";

const source = Type.Literal("hv_risk_settings");
const timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const observation = <T extends TSchema>(value: T) => Type.Object({
  status: Type.Literal("configured"), value, source: Type.String(), interpretation: Type.String(),
}, { additionalProperties: false });
const unknown = Type.Object({
  status: Type.Literal("unknown"), value: Type.Null(), source, interpretation: Type.String(),
}, { additionalProperties: false });
const unlimited = Type.Object({
  status: Type.Literal("unlimited"), value: Type.Null(), source, interpretation: Type.String(),
}, { additionalProperties: false });
const limit = <T extends TSchema>(value: T) => Type.Union([observation(value), unlimited, unknown]);
// Exact, positive decimal strings. No exponent, numeric coercion, zero or final newline.
const positiveDecimal = Type.String({ maxLength: 80, pattern: "^(?=[0-9.]*[1-9])(0|[1-9][0-9]*)(\\.[0-9]+)?(?![\\s\\S])" });
const instruments = Type.Array(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}(?![\\s\\S])" }), {
  minItems: 1, maxItems: 50, uniqueItems: true,
});

/** Current host policy, separate from venue capacity and from execution approval. */
export const HostRiskSchema = Type.Object({
  agentId: Type.String(),
  status: Type.Union([Type.Literal("configured"), Type.Literal("missing"), Type.Literal("malformed"), Type.Literal("read_failed")]),
  observedAt: timestamp,
  updatedAt: Type.Union([timestamp, Type.Null()]),
  source,
  policyRevision: Type.Union([Type.String({ pattern: "^sha256:[a-f0-9]{64}(?![\\s\\S])" }), Type.Null()]),
  revisionKind: Type.Literal("content-sha256"),
  interpretation: Type.String(),
  tradingEnabled: Type.Union([observation(Type.Boolean()), unknown]),
  allowedInstruments: limit(instruments),
  maxOrderNotional: limit(positiveDecimal),
  maxTotalNotional: limit(positiveDecimal),
}, { additionalProperties: false });
export type HostRisk = Static<typeof HostRiskSchema>;
