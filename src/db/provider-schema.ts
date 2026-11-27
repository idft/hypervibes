import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

export type ProviderConnection = {
  providerId: string; authType: "api_key" | "oauth"; ciphertext: string;
  keyId: string; catalog: string | null; updatedAt: number;
};
export const providerConnections = defineDocFamily<{ connections: Record<string, ProviderConnection> }, null>({
  kind: "providers.connections", version: 1, scope: "session", family: true,
  initial: () => ({ connections: {} }), checkpointWhen: () => true,
});
export const installation = defineDoc<{ deviceId: string }>({
  kind: "providers.installation", version: 1, scope: "session",
  initial: () => ({ deviceId: "" }), checkpointWhen: () => true,
});
