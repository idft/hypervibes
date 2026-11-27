import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import { providerConnections } from "../db/provider-schema.js";
import { testConfig } from "../test-config.js";
import { DocumentCredentials } from "./credential-store.js";

let directory: string;
let db: SharedDatabase;
let owner: DocumentCredentials;
let other: DocumentCredentials;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "hv-credentials-"));
  db = new SharedDatabase(await openDatabase(join(directory, "data.sqlite")));
  const key = testConfig({ APP_SQLITE_PATH: join(directory, "unused.sqlite"), AGENTS_ENCRYPTION_KEY: "19".repeat(32) }).encryptionKey;
  owner = new DocumentCredentials(db, "owner", key);
  other = new DocumentCredentials(db, "other", key);
});
afterEach(async () => { await db.close(); await rm(directory, { recursive: true, force: true }); });

it("isolates users, persists encrypted credentials, and preserves catalogs on credential refresh", async () => {
  await owner.modify("test", async () => ({ type: "api_key", key: "owner-secret" }));
  await other.modify("test", async () => ({ type: "api_key", key: "other-secret" }));
  expect(await owner.read("test")).toEqual({ type: "api_key", key: "owner-secret" });
  expect(await other.read("test")).toEqual({ type: "api_key", key: "other-secret" });
  await db.documents(async (tx) => {
    const connection = (await tx.doc(providerConnections, "owner", null)).connections.test!;
    expect(connection.ciphertext).not.toContain("owner-secret");
    connection.catalog = "{}";
  });
  await owner.modify("test", async () => ({ type: "api_key", key: "rotated-secret" }));
  expect(await owner.catalogStore().read("test")).toEqual({});
  await db.close();
  db = new SharedDatabase(await openDatabase(join(directory, "data.sqlite")));
  const key = testConfig({ APP_SQLITE_PATH: join(directory, "unused.sqlite"), AGENTS_ENCRYPTION_KEY: "19".repeat(32) }).encryptionKey;
  owner = new DocumentCredentials(db, "owner", key);
  expect(await owner.read("test")).toEqual({ type: "api_key", key: "rotated-secret" });
});

it("does not hold a document commit during refresh and serializes delete after refresh", async () => {
  await owner.modify("test", async () => ({ type: "api_key", key: "before" }));
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const refresh = owner.modify("test", async () => { started(); await gate; return { type: "api_key", key: "after" }; });
  await ready;
  expect(await db.documents(async () => true)).toBe(true);
  const deletion = owner.delete("test");
  release();
  await Promise.all([refresh, deletion]);
  expect(await owner.read("test")).toBeUndefined();
  expect(await owner.list()).toEqual([]);
});

it("rejects ciphertext copied to a different user", async () => {
  await owner.modify("test", async () => ({ type: "api_key", key: "owner-secret" }));
  await other.modify("test", async () => ({ type: "api_key", key: "other-secret" }));
  await db.documents(async (tx) => {
    const ciphertext = (await tx.doc(providerConnections, "owner", null)).connections.test!.ciphertext;
    (await tx.doc(providerConnections, "other", null)).connections.test!.ciphertext = ciphertext;
  });
  await expect(other.read("test")).rejects.toThrow("identity mismatch");
  expect(await owner.read("test")).toEqual({ type: "api_key", key: "owner-secret" });
});
