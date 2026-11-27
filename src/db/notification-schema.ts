import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { NotificationRecord, NotificationResult } from "../notifications/contracts.js";
export type NotificationEntry = NotificationRecord & {
  eventKey: string; chatId: number | null; botTokenHash: string | null; messageIds: number[]; nextAttemptAt: number;
};
export const NotificationDocument = defineDocFamily<{ value: NotificationEntry | null }, null>({
  kind: "hv.notification", version: 1, family: true, scope: "session", initial: () => ({ value: null }), checkpointWhen: () => false,
});
export const NotificationSettingsDocument = defineDocFamily<{ initialized: boolean; enabled: boolean; submissions: boolean; fills: boolean; enabledSince: number; fillsSince: number }, null>({
  kind: "hv.notification-settings", version: 1, family: true, scope: "session", initial: () => ({ initialized: false, enabled: true, submissions: true, fills: true, enabledSince: 0, fillsSince: 0 }), checkpointWhen: () => false,
});
export const NotificationOperationDocument = defineDocFamily<{ requestHash: string; result: NotificationResult | null }, null>({
  kind: "hv.notification-operation", version: 1, family: true, scope: "session", initial: () => ({ requestHash: "", result: null }), checkpointWhen: () => false,
});
export const NotificationIndex = defineDoc<{ ids: string[]; agentIds: Record<string, string[]>; pendingIds: string[]; operationKeys: string[]; byEvent: Record<string, string> }>({
  kind: "hv.notification-index", version: 1, scope: "session", initial: () => ({ ids: [], agentIds: {}, pendingIds: [], operationKeys: [], byEvent: {} }), checkpointWhen: () => false,
});
