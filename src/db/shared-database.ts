import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, type Session, type Storage, type Tx } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** One native connection and queue, with isolated Durable namespaces for each owner. */
export class SharedDatabase {
  private readonly connection: Promise<NodeSqliteDatabase>;
  private application?: Promise<Session>;
  private readonly agents = new Map<string, Promise<Storage>>();
  private closing?: Promise<void>;
  private failed = false;

  constructor(connection: NodeSqliteDatabase | Promise<NodeSqliteDatabase>) {
    this.connection = Promise.resolve(connection);
    // Observe eager connection failures even before the first document request.
    void this.connection.catch(() => { this.failed = true; });
  }

  get available() { return !this.closing && !this.failed; }

  private assertAvailable() {
    if (!this.available) throw new Error("Database is closed or unavailable");
  }

  /** Storage owns its namespace, but only SharedDatabase owns the native connection. */
  private async storage(prefix: string): Promise<Storage> {
    const connection = await this.connection;
    const borrowed = new Proxy(connection, {
      get(target, property) {
        if (property === "close") return async () => {};
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return SqliteStorage.open(borrowed, { prefix });
  }

  private session(): Promise<Session> {
    this.assertAvailable();
    return this.application ??= this.storage("hv_application_").then((storage) => {
      const session = createSession(storage);
      session.subscribeClose(() => { if (!this.closing) this.failed = true; });
      return session;
    }).catch((error: unknown) => { this.failed = true; throw error; });
  }

  /** Initialize the application namespace without creating any domain records. */
  async ready(): Promise<void> { await this.session(); }

  /** One application-scoped native transaction, shared across domain services. */
  async documents<T>(change: (tx: Tx) => T | Promise<T>): Promise<T> {
    const session = await this.session();
    return session.commit(change, context);
  }

  /** One namespace per agent. Its harness must close before application shutdown. */
  async agentStorage(agentId: string): Promise<Storage> {
    this.assertAvailable();
    if (!agentId) throw new Error("Agent ID is required");
    const existing = this.agents.get(agentId);
    if (existing) return existing;
    const prefix = `hv_agent_${createHash("sha256").update(agentId).digest("hex")}_`;
    const opening = this.storage(prefix).then((storage) => new Proxy(storage, {
      get: (target, property) => {
        if (property === "close") return async () => {
          try { await target.close(context); }
          finally { if (this.agents.get(agentId) === opening) this.agents.delete(agentId); }
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })).catch((error: unknown) => {
      if (this.agents.get(agentId) === opening) this.agents.delete(agentId);
      throw error;
    });
    this.agents.set(agentId, opening);
    return opening;
  }

  /** Seal admission, drain admitted work, and close the owned native connection. */
  close(): Promise<void> {
    return this.closing ??= this.closeOwned();
  }

  private async closeOwned(): Promise<void> {
    const results = await Promise.allSettled([
      ...(this.application ? [this.application.then((session) => session.close(context))] : []),
      ...Array.from(this.agents.values(), (storage) => storage.then((value) => value.close(context))),
    ]);
    this.agents.clear();
    try { await (await this.connection).close(); }
    catch (error) { results.push({ status: "rejected", reason: error }); }
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
    if (errors.length) throw new AggregateError(errors, "Failed to close application storage");
  }
}

export type ApplicationDatabase = SharedDatabase;
export function applicationDatabase(database: SharedDatabase): ApplicationDatabase { return database; }
