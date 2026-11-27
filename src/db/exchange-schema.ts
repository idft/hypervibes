/** Per-user exchange configuration. Ciphertext uses base64 for document storage. */
export type HyperliquidSettingsRow = {
  userId: string;
  apiWalletAddress: string | null;
  privateKeyCiphertext: string | null;
  privateKeyKeyId: string | null;
  apiWalletApprovedAt: number | null;
  apiWalletExpiresAt: number | null;
  apiWalletExpiryCheckedAt: number | null;
  builderFeeTenthsOfBp: number;
  builderFeeApprovedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
