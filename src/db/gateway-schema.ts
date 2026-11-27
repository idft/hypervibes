/** The gateway kinds the application understands. */
export const GATEWAY_TYPES = ["telegram"] as const;
export type GatewayType = (typeof GATEWAY_TYPES)[number];

/** Runtime projection; encrypted bytes are encoded as base64 in documents. */
export interface GatewayRow {
  agentId: string;
  type: GatewayType;
  botTokenCiphertext: Buffer;
  botTokenHash: string;
  keyId: string;
  botUsername: string;
  chatId: number | null;
  chatUsername: string | null;
  updatedAt: number;
}
