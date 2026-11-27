import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { AgentError } from "../agents/agent-input.js";
import type { EncryptionKeySetting } from "../config.js";
import { getAgent } from "../db/agent-schema.js";
import { GATEWAY_TYPES, type GatewayRow, type GatewayType } from "../db/gateway-schema.js";
import type { ApplicationDatabase } from "../db/shared-database.js";
import { decryptSecret, encryptSecret } from "../hyperliquid/crypto.js";

type StoredGateway = Omit<GatewayRow, "botTokenCiphertext"> & { botTokenCiphertext: string };
const GatewayDoc = defineDocFamily<{ row: StoredGateway | null }, null>({
  kind: "hv.gateway", version: 1, family: true, scope: "session",
  initial: () => ({ row: null }), checkpointWhen: () => true,
});
const GatewayIndex = defineDocFamily<{ agentIds: string[] }, null>({
  kind: "hv.gateway-index", version: 1, family: true, scope: "session",
  initial: () => ({ agentIds: [] }), checkpointWhen: () => true,
});
const GatewayToken = defineDocFamily<{ owner: string | null }, null>({
  kind: "hv.gateway-token", version: 1, family: true, scope: "session",
  initial: () => ({ owner: null }), checkpointWhen: () => true,
});
const gatewayKey = (agentId: string, type: GatewayType) => JSON.stringify([agentId, type]);

/** Render-safe projection; never contains token material. */
export interface GatewayStatus {
  hasToken: boolean;
  connected: boolean;
  botUsername: string | null;
  chatId: number | null;
  chatUsername: string | null;
  error?: string;
}

export function hashBotToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function getGatewayInTx(tx: Tx, agentId: string, type: GatewayType): Promise<GatewayRow | undefined> {
  const row = (await tx.doc(GatewayDoc, gatewayKey(agentId, type), null)).row;
  return row ? { ...row, botTokenCiphertext: Buffer.from(row.botTokenCiphertext, "base64") } : undefined;
}

export async function getTelegramGateway(tx: Tx, agentId: string): Promise<GatewayRow | undefined> {
  return getGatewayInTx(tx, agentId, "telegram");
}

export async function getGateway(db: ApplicationDatabase, agentId: string, type: GatewayType): Promise<GatewayRow | undefined> {
  return db.documents((tx) => getGatewayInTx(tx, agentId, type));
}

/** Every configured gateway of one type; token presence means the endpoint should run. */
export async function listGateways(db: ApplicationDatabase, type: GatewayType): Promise<GatewayRow[]> {
  return db.documents(async (tx) => {
    const index = await tx.doc(GatewayIndex, type, null);
    const rows = await Promise.all(index.agentIds.map((id) => getGatewayInTx(tx, id, type)));
    return rows.filter((row): row is GatewayRow => row !== undefined);
  });
}

export function decryptGatewayToken(key: EncryptionKeySetting | undefined, row: GatewayRow): string | undefined {
  if (!key || row.keyId !== key.id) return undefined;
  try { return decryptSecret(key, row.botTokenCiphertext); }
  catch { return undefined; }
}

/** The token claim and gateway commit together; no two Agents can share a bot. */
export async function saveGatewayToken(db: ApplicationDatabase, key: EncryptionKeySetting, agentId: string, type: GatewayType, token: string, botUsername: string): Promise<void> {
  const botTokenHash = hashBotToken(token);
  const botTokenCiphertext = Buffer.from(encryptSecret(key, token)).toString("base64");
  await db.documents(async (tx) => {
    if (!await getAgent(tx, agentId)) throw new AgentError("Agent not found.", 404);
    const owner = gatewayKey(agentId, type);
    const claim = await tx.doc(GatewayToken, botTokenHash, null);
    if (claim.owner !== null) throw new AgentError("This bot is already linked to another Agent.", 409);
    const doc = await tx.doc(GatewayDoc, owner, null);
    if (doc.row) throw new AgentError("A gateway is already configured for this Agent.", 409);
    doc.row = { agentId, type, botTokenCiphertext, botTokenHash, keyId: key.id, botUsername, chatId: null, chatUsername: null, updatedAt: Date.now() };
    claim.owner = owner;
    (await tx.doc(GatewayIndex, type, null)).agentIds.push(agentId);
  });
}

export async function bindGatewayChat(db: ApplicationDatabase, agentId: string, type: GatewayType, chatId: number, chatUsername: string | undefined): Promise<boolean> {
  return db.documents(async (tx) => {
    const doc = await tx.doc(GatewayDoc, gatewayKey(agentId, type), null);
    if (!doc.row) return false;
    doc.row.chatId = chatId;
    // An omitted username must not erase the previous username.
    if (chatUsername !== undefined) doc.row.chatUsername = chatUsername;
    doc.row.updatedAt = Date.now();
    return true;
  });
}

async function deleteGatewayInTx(tx: Tx, agentId: string, type: GatewayType): Promise<boolean> {
  const owner = gatewayKey(agentId, type);
  const doc = await tx.doc(GatewayDoc, owner, null);
  if (!doc.row) return false;
  await tx.retireDoc(GatewayToken, doc.row.botTokenHash);
  const index = await tx.doc(GatewayIndex, type, null);
  index.agentIds = index.agentIds.filter((id) => id !== agentId);
  await tx.retireDoc(GatewayDoc, owner);
  return true;
}

export async function deleteGateway(db: ApplicationDatabase, agentId: string, type: GatewayType): Promise<boolean> {
  return db.documents((tx) => deleteGatewayInTx(tx, agentId, type));
}

/** Called by Agent deletion inside the same application commit. */
export async function deleteAgentGateways(tx: Tx, agentId: string): Promise<void> {
  for (const type of GATEWAY_TYPES) await deleteGatewayInTx(tx, agentId, type);
}

export function gatewayStatus(row: GatewayRow | undefined, error?: string): GatewayStatus {
  if (!row) return { hasToken: false, connected: false, botUsername: null, chatId: null, chatUsername: null };
  return { hasToken: true, connected: row.chatId !== null, botUsername: row.botUsername, chatId: row.chatId, chatUsername: row.chatUsername, ...(error ? { error } : {}) };
}
