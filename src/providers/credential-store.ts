import type { AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai";
import type { ModelsStore, ModelsStoreEntry } from "@earendil-works/pi-ai";
import type { EncryptionKeySetting } from "../config.js";
import { providerConnections } from "../db/provider-schema.js";
import type { ApplicationDatabase } from "../db/shared-database.js";
import { decryptSecret, encryptSecret } from "../hyperliquid/crypto.js";
import { AgentError } from "../agents/agent-input.js";

/** One instance per user, shared by all of that user's harnesses. */
export class DocumentCredentials implements CredentialStore {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(private readonly db: ApplicationDatabase, private readonly userId: string, private readonly key: EncryptionKeySetting | undefined) {}
  requireKey() {
    if (!this.key) throw new AgentError("Provider connections require AGENTS_ENCRYPTION_KEY on the server.", 503);
    return this.key;
  }
  private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(id) ?? Promise.resolve()).then(operation);
    const settled = result.then(() => {}, () => {});
    this.pending.set(id, settled);
    void settled.then(() => { if (this.pending.get(id) === settled) this.pending.delete(id); });
    return result;
  }
  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const row = await this.db.documents(async (tx) => {
      const row = (await tx.doc(providerConnections, this.userId, null)).connections[providerId];
      return row ? { ...row } : undefined;
    });
    if (!row) return undefined;
    const key = this.requireKey();
    if (row.keyId !== key.id) throw new Error("Provider encryption key is unavailable");
    const payload = JSON.parse(decryptSecret(key, Buffer.from(row.ciphertext, "base64"))) as { userId?: unknown; providerId?: unknown; credential?: Credential };
    if (payload.userId !== this.userId || payload.providerId !== providerId || payload.credential?.type !== row.authType) {
      throw new Error("Provider credential identity mismatch");
    }
    return payload.credential;
  }
  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return this.db.documents(async (tx) => Object.values((await tx.doc(providerConnections, this.userId, null)).connections)
      .map((row) => ({ providerId: row.providerId, type: row.authType })));
  }
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.serialize(providerId, async () => {
      options?.signal?.throwIfAborted();
      const current = await this.read(providerId, options);
      // OAuth refresh may use the network here. Hold only the per-provider
      // mutex, never an application document commit across this callback.
      const next = await fn(current);
      if (next === undefined) return current;
      const key = this.requireKey();
      const values = { authType: next.type, ciphertext: Buffer.from(encryptSecret(key, JSON.stringify({ userId: this.userId, providerId, credential: next }))).toString("base64"), keyId: key.id, updatedAt: Date.now() };
      await this.db.documents(async (tx) => {
        const doc = await tx.doc(providerConnections, this.userId, null);
        doc.connections[providerId] = { providerId, catalog: doc.connections[providerId]?.catalog ?? null, ...values };
      });
      return next;
    });
  }
  delete(providerId: string, options?: AuthOperationOptions) {
    return this.serialize(providerId, async () => {
      options?.signal?.throwIfAborted();
      await this.db.documents(async (tx) => { delete (await tx.doc(providerConnections, this.userId, null)).connections[providerId]; });
    });
  }
  catalogStore(): ModelsStore {
    return {
      read: async (id) => {
        const catalog = await this.db.documents(async (tx) => (await tx.doc(providerConnections, this.userId, null)).connections[id]?.catalog);
        return catalog ? JSON.parse(catalog) as ModelsStoreEntry : undefined;
      },
      write: async (id, entry) => {
        await this.db.documents(async (tx) => {
          const row = (await tx.doc(providerConnections, this.userId, null)).connections[id];
          if (row) row.catalog = JSON.stringify(entry);
        });
      },
      delete: async (id) => { await this.db.documents(async (tx) => {
        const row = (await tx.doc(providerConnections, this.userId, null)).connections[id];
        if (row) row.catalog = null;
      }); },
    };
  }
  async drain() { await Promise.all(this.pending.values()); }
}
