/** Application order records. Amounts remain exact strings in the serialized views. */
export type OrderRequest = { id: string; agentId: string; account: string; requestKey: string; kind: string; input: string; createdAt: number };
export type OrderAction = { id: string; requestId: string; ordinal: number; payload: string; state: string; nonce: number | null; expiresAt: number; updatedAt: number };
export type OrderItem = { id: string; actionId: string; ordinal: number; symbol: string; cloid: string | null; oid: string | null; active: number; view: string; updatedAt: number };
export type OrderEvent = { id: number; itemId: string; source: string; time: number; data: string };
