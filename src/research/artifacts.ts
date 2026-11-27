import { copyDocumentValue } from "../db/document-value.js";
import { createHash, randomUUID } from "node:crypto";
import type { SharedDatabase } from "../db/shared-database.js";
import { defineDoc, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { memoryDocuments, type MemoryPublication } from "../memory/documents.js";
import { AgentError } from "../agents/agent-input.js";

export const artifactTypes = ["text/markdown", "text/plain", "text/csv", "application/json", "image/png", "image/jpeg", "image/webp"] as const;
export interface ArtifactInput {
  title: string; description?: string; mediaType: typeof artifactTypes[number]; content: string; encoding?: "utf8" | "base64";
  tags?: string[]; instrument?: string; interval?: string; attachments?: string[]; retained?: boolean;
}
export interface ArtifactMeta {
  id: string; agentId: string; title: string; description: string; mediaType: string; size: number;
  tags: string[]; instrument: string; interval: string; createdAt: number; expiresAt: number | null;
  conversationId: number | null; taskId: number | null; protectedByMemory?: boolean;
}
type ArtifactRecord = Omit<ArtifactMeta, "protectedByMemory"> & {attachments: string[]};
/** Small, Agent-scoped metadata and replay receipts. Never contains artifact bytes. */
export const artifactDocuments = defineDocFamily<{items: ArtifactRecord[]; receipts: Record<string, {id: string; hash: string}>}, null>({kind: "hv.artifacts", scope: "session", family: true, version: 1, initial: () => ({items: [], receipts: {}}), checkpointWhen: () => true});
const artifactAgentIndex = defineDoc({kind: "hv.artifact-agents", scope: "session", version: 1, initial: () => ({agentIds: [] as string[]}), checkpointWhen: () => true});
/** One immutable payload per document; metadata operations never hydrate it. */
export const artifactPayloadDocuments = defineDocFamily<{base64: string | null}, null>({kind: "hv.artifact-payload", scope: "session", family: true, version: 1, initial: () => ({base64: null}), checkpointWhen: () => true});
export const artifactPayloadKey = (agentId: string, id: string) => JSON.stringify([agentId,id]);
export function artifactProtected(items: readonly ArtifactRecord[], memories: readonly MemoryPublication[], id: string) {
  return memories.some(memory => memory.artifactIds.includes(id) || items.some(parent => memory.artifactIds.includes(parent.id) && parent.attachments.includes(id)));
}
export function artifactVisible(items: readonly ArtifactRecord[], memories: readonly MemoryPublication[], id: string, now: number): boolean {
  const item = items.find(item => item.id === id);
  return !!item && (item.expiresAt === null || item.expiresAt > now || artifactProtected(items, memories, id) || items.some(parent => parent.attachments.includes(id) && (parent.expiresAt === null || parent.expiresAt > now || artifactProtected(items, memories, parent.id))));
}
const maxBytes = 5 * 1024 * 1024;
function text(value: string, max: number, label: string) { if (typeof value !== "string" || value.length > max) throw new AgentError(`Invalid ${label}`); return value.trim(); }

/** Immutable payloads and metadata share the application Durable document store. */
export class ArtifactService {
  constructor(private readonly db: SharedDatabase) {}
  private async cleanupTx(tx: Tx, now: number) {
    const index = await tx.doc(artifactAgentIndex);
    let remaining = 100;
    for (const agentId of index.agentIds) {
      const state = await tx.doc(artifactDocuments,agentId,null), items = state.items;
      const memories = (await tx.doc(memoryDocuments, agentId, null)).publications;
      const expired = new Set(items.filter(item => !artifactVisible(items,memories,item.id,now) && remaining-- > 0).map(item => item.id));
      for (const id of expired) await tx.retireDoc(artifactPayloadDocuments,artifactPayloadKey(agentId,id));
      if (expired.size) state.items = items.filter(item => !expired.has(item.id));
      if (remaining <= 0) break;
    }
  }

  async cleanup(now = Date.now()) { await this.db.documents(tx => this.cleanupTx(tx, now)); }
  async create(agentId: string, operationKey: string, input: ArtifactInput, producer: { conversationId?: number; taskId?: number } = {}) {
    const title = text(input.title, 160, "title");
    if (!title || !artifactTypes.includes(input.mediaType)) throw new AgentError("Invalid artifact type/title");
    const description = text(input.description ?? "", 1000, "description");
    if (typeof input.content !== "string" || input.content.length > maxBytes * 1.4) throw new AgentError("Artifact exceeds 5 MiB");
    const image = input.mediaType.startsWith("image/");
    if (image !== (input.encoding === "base64")) throw new AgentError("Images require base64; text requires UTF-8");
    const payload = Buffer.from(input.content, image ? "base64" : "utf8");
    // Round-trip validation avoids permissive decoding and deep-regex stack
    // exhaustion on multi-megabyte images.
    if (image && payload.toString("base64") !== input.content) throw new AgentError("Invalid base64");
    if (!payload.length || payload.length > maxBytes) throw new AgentError("Artifacts must contain 1 byte to 5 MiB");
    if (image) {
      const valid = input.mediaType === "image/png" ? payload.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : input.mediaType === "image/jpeg" ? payload[0] === 255 && payload[1] === 216 && payload[2] === 255 : payload.toString("ascii", 0, 4) === "RIFF" && payload.toString("ascii", 8, 12) === "WEBP";
      if (!valid) throw new AgentError("Image signature does not match its type");
    }
    if (input.mediaType === "application/json") { try { JSON.parse(input.content); } catch { throw new AgentError("Invalid JSON artifact"); } }
    if (input.tags && (!Array.isArray(input.tags) || input.tags.length > 12)) throw new AgentError("At most 12 tags");
    const tags = [...new Set((input.tags ?? []).map((tag) => text(tag, 40, "tag").toLowerCase()))].filter(Boolean).sort();
    const instrument = text(input.instrument ?? "", 64, "instrument"), interval = text(input.interval ?? "", 8, "interval");
    const embedded = input.mediaType === "text/markdown" ? [...input.content.matchAll(/artifact:([a-f0-9-]{36})/g)].map((match) => match[1]!) : [];
    const attachments = [...new Set([...(input.attachments ?? []), ...embedded])].sort();
    if (attachments.length > 20 || attachments.some((id) => !/^[a-f0-9-]{36}$/.test(id))) throw new AgentError("Invalid attachments (maximum 20)");
    if (attachments.length && input.mediaType !== "text/markdown") throw new AgentError("Only Markdown reports may contain attachments");
    const hash = createHash("sha256").update(JSON.stringify({ title, description, mediaType: input.mediaType, tags, instrument, interval, attachments, retained: Boolean(input.retained) })).update(payload).digest("hex");
    return this.db.documents(async (tx) => {
      const state = await tx.doc(artifactDocuments,agentId,null);
      const receiptKey = JSON.stringify(operationKey);
      const existing = state.receipts[receiptKey];
      if (existing) {
        if (existing.hash !== hash) throw new AgentError("Artifact operation key reused with different content", 409);
        return this.metadata(tx, agentId, existing.id);
      }
      await this.cleanupTx(tx, Date.now());
      for (const id of attachments) {
        const child = await this.metadata(tx, agentId, id);
        if (child.mediaType === "text/markdown") throw new AgentError("Nested reports are not supported");
      }
      const library = state.items;
      if (library.reduce((sum,item) => sum + item.size,0) + payload.length > 100 * 1024 * 1024 || library.length >= 2000) throw new AgentError("Agent artifact quota reached. Delete old artifacts.", 409);
      const id = randomUUID(), now = Date.now();
      const index = await tx.doc(artifactAgentIndex);
      if (!index.agentIds.includes(agentId)) index.agentIds.push(agentId);
      (await tx.doc(artifactPayloadDocuments,artifactPayloadKey(agentId,id),null)).base64 = payload.toString("base64");
      library.push({id,agentId,title,description,mediaType: input.mediaType,size: payload.length,tags,instrument,interval,conversationId: producer.conversationId ?? null,taskId: producer.taskId ?? null,createdAt: now,expiresAt: input.retained ? null : now + 7 * 86400_000,attachments});
      state.receipts[receiptKey] = {id,hash};
      return this.metadata(tx, agentId, id);
    });
  }
  /** Trusted tool task identity is immutable; reuse its original exported snapshot. */
  async operation(agentId: string, operationKey: string) {
    return this.db.documents(async (tx) => {
      const receipt = (await tx.doc(artifactDocuments,agentId,null)).receipts[JSON.stringify(operationKey)];
      return receipt ? this.metadata(tx, agentId, receipt.id) : undefined;
    });
  }
  private async metadata(tx: Tx, agentId: string, id: string): Promise<ArtifactMeta> {
    const items = (await tx.doc(artifactDocuments,agentId,null)).items;
    const memories = (await tx.doc(memoryDocuments, agentId, null)).publications;
    if (!artifactVisible(items, memories, id, Date.now())) throw new AgentError("Artifact unavailable or expired",404);
    const {attachments: _attachments, ...item} = items.find(item => item.id === id)!;
    void _attachments;
    return copyDocumentValue({...item, protectedByMemory: artifactProtected(items, memories, id)});
  }
  async list(agentId: string, filters: { offset?: number; instrument?: string; interval?: string; tag?: string; query?: string } = {}) {
    const offset = filters.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw new AgentError("Invalid artifact offset");
    return this.db.documents(async tx => {
      const items = (await tx.doc(artifactDocuments,agentId,null)).items;
      const memories = (await tx.doc(memoryDocuments, agentId, null)).publications;
      const page = items.filter(item => artifactVisible(items, memories, item.id, Date.now()) && (!filters.instrument || item.instrument === filters.instrument) && (!filters.interval || item.interval === filters.interval) && (!filters.tag || item.tags.includes(filters.tag)) && (!filters.query || (item.title + " " + item.description).toLowerCase().includes(filters.query.toLowerCase()))).sort((a,b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(offset,offset+51);
      return {items: await Promise.all(page.slice(0,50).map(item => this.metadata(tx,agentId,item.id))), nextOffset: page.length > 50 ? offset+50 : null};
    });
  }
  async get(agentId: string, id: string) {
    return this.db.documents(async tx => {
      const item = await this.metadata(tx,agentId,id);
      const items = (await tx.doc(artifactDocuments,agentId,null)).items;
      const row = items.find(item => item.id === id)!;
      const payload = (await tx.doc(artifactPayloadDocuments,artifactPayloadKey(agentId,id),null)).base64;
      if (payload === null) throw new Error("Artifact metadata has no payload");
      return {...item,payload: Buffer.from(payload,"base64"),attachments: items.filter(item => row.attachments.includes(item.id)).map(({id,title,mediaType}) => ({id,title,mediaType}))};
    });
  }
  async read(agentId: string, id: string, offset = 0, limit = 16000) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16000) throw new AgentError("Invalid read bounds");
    const { payload, attachments, ...item } = await this.get(agentId, id);
    const content = item.mediaType.startsWith("image/") ? null : payload.toString("utf8");
    return { ...item, attachments, content: content?.slice(offset, offset + limit) ?? null, nextOffset: content && offset + limit < content.length ? offset + limit : null };
  }
  async retention(agentId: string, id: string, retained: boolean) {
    await this.db.documents(async tx => {
      const item = await this.metadata(tx,agentId,id);
      if (!retained && item.protectedByMemory) throw new AgentError("Artifact is evidence referenced by a memory; retention cannot be removed.",409);
      (await tx.doc(artifactDocuments,agentId,null)).items.find(item => item.id === id)!.expiresAt = retained ? null : Date.now()+7*86400_000;
    });
  }
  async remove(agentId: string, id: string) {
    await this.db.documents(async tx => {
      const item = await this.metadata(tx,agentId,id);
      if (item.protectedByMemory) throw new AgentError("Artifact is evidence referenced by a memory and cannot be deleted.",409);
      const state = await tx.doc(artifactDocuments,agentId,null), items = state.items;
      const memories = (await tx.doc(memoryDocuments,agentId,null)).publications;
      if (items.some(parent => parent.attachments.includes(id) && artifactVisible(items,memories,parent.id,Date.now()))) throw new AgentError("Artifact is attached to a report. Delete the report first.",409);
      state.items = items.filter(item => item.id !== id);
      await tx.retireDoc(artifactPayloadDocuments,artifactPayloadKey(agentId,id));
    });
  }
}

export async function deleteArtifactDocuments(tx: Tx, agentId: string) {
  const state = await tx.doc(artifactDocuments,agentId,null);
  for (const item of state.items) await tx.retireDoc(artifactPayloadDocuments,artifactPayloadKey(agentId,item.id));
  await tx.retireDoc(artifactDocuments,agentId);
  const index = await tx.doc(artifactAgentIndex);
  index.agentIds = index.agentIds.filter(id => id !== agentId);
}
