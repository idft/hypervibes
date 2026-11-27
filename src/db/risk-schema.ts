import { defineDocFamily } from "@earendil-works/pi-durable";
export type RiskSettingsRecord = { agentId: string; tradingEnabled: boolean; allowedInstruments: string[] | null; maxOrderNotional: string | null; maxTotalNotional: string | null; updatedAt: number };
export const RiskSettingsDocument = defineDocFamily<{ value: RiskSettingsRecord | null }, null>({
  kind: "hv.risk.settings", version: 1, family: true, scope: "session", initial: () => ({ value: null }), checkpointWhen: () => true,
});
