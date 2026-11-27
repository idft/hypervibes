import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tx } from "@earendil-works/pi-durable";
import { currentUser } from "./auth-user.js";
import { authRecord, authRecordKey, readAuthRecords, putAuthRecord, pruneExpiredAuthRecords } from "./db/auth-schema.js";
import { createAuth } from "./auth.js";
import { openDatabase } from "./db/database.js";
import { SharedDatabase } from "./db/shared-database.js";
import type { AppConfig } from "./config.js";

async function createRuntime(config: AppConfig) {
  const db = new SharedDatabase(await openDatabase(config.databasePath));
  return { db, auth: createAuth(db, config), close: () => db.close() };
}
import { testConfig } from "./test-config.js";

// Local test-only EOA: no RPC, exchange credentials or real wallet is used.
const wallet = privateKeyToAccount(`0x${"11".repeat(32)}`);
const otherWallet = privateKeyToAccount(`0x${"22".repeat(32)}`);
const origin = "http://localhost:3003";
const cookies = (response: Response) => response.headers.getSetCookie()
  .filter((cookie) => !cookie.includes("Max-Age=0"))
  .map((cookie) => cookie.split(";")[0]).join("; ");
let ipSuffix = 0;

describe("Better Auth SIWE on durable documents", () => {
  let directory: string;
  let runtime: Awaited<ReturnType<typeof createRuntime>>;
  let ip: string;
  const records = (model: string) => runtime.db.documents(async (tx) =>
    readAuthRecords(tx, model));
  function trackRecordReads() {
    const reads: string[] = [];
    const original = runtime.db.documents.bind(runtime.db);
    const track = <T>(change: (tx: Tx) => T | Promise<T>): Promise<T> => original((tx) => change(new Proxy(tx, {
      get(target, property) {
        if (property !== "doc") {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          if (args[0] === authRecord) reads.push(String(args[1]));
          return Reflect.apply(target.doc, target, args);
        };
      },
    })));
    const spy = vi.spyOn(runtime.db, "documents").mockImplementation(track);
    return { reads, stop: () => spy.mockRestore() };
  }
  const config = () => testConfig({ APP_SQLITE_PATH: join(directory, "test.sqlite") });
  const headers = (cookie = "", requestOrigin = origin) => new Headers({
    "content-type": "application/json", origin: requestOrigin, cookie, "x-hv-client-ip": ip,
  });
  const request = (path: string, body?: unknown, cookie = "", requestOrigin = origin) => runtime.auth.handler(new Request(`${origin}/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: headers(cookie, requestOrigin),
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  async function challenge(overrides: Partial<Parameters<typeof createSiweMessage>[0]> = {}) {
    const response = await request("/siwe/nonce", {});
    expect(response.status).toBe(200);
    const { nonce } = await response.json() as { nonce: string };
    expect(nonce).toMatch(/^[a-zA-Z0-9]{8,250}$/);
    const now = new Date();
    const message = createSiweMessage({
      address: wallet.address, chainId: 1, domain: "localhost:3003", uri: `${origin}/login`,
      version: "1", nonce, issuedAt: now, expirationTime: new Date(now.getTime() + 300_000), ...overrides,
    });
    return { nonce, cookie: cookies(response), message, signature: await wallet.signMessage({ message }) };
  }
  async function login() {
    const proof = await challenge();
    const response = await request("/siwe/verify", { message: proof.message, signature: proof.signature }, proof.cookie);
    expect(response.status).toBe(200);
    return { response, cookie: cookies(response) };
  }
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hypervibes-auth-"));
    ip = `127.0.0.${++ipSuffix}`;
    runtime = await createRuntime(config());
  });
  afterEach(async () => {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates a wallet-only user and persistent session, exposing only public identity", async () => {
    const { cookie, response } = await login();
    const setCookie = response.headers.getSetCookie().find((value) => value.includes("hv_auth.session_token="));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=604800");
    const identity = await currentUser(runtime, headers(cookie));
    expect(identity).toEqual({ id: expect.any(String), walletAddress: wallet.address });
    expect((await records("hvAuthAccounts")).map((row) => row.providerId)).toEqual(["siwe"]);
    await runtime.close();
    runtime = await createRuntime(config());
    expect(await currentUser(runtime, headers(cookie))).toEqual(identity);
    expect(await records("hvUsers")).toHaveLength(1);
  });

  it("reuses the same user on subsequent logins", async () => {
    const first = await login();
    const second = await login();
    expect(await currentUser(runtime, headers(first.cookie))).toEqual(await currentUser(runtime, headers(second.cookie)));
    expect(await records("hvUsers")).toHaveLength(1);
    expect(await records("hvWalletAddresses")).toHaveLength(1);
    expect(await records("hvAuthAccounts")).toHaveLength(1);
  });

  it("rejects missing, tampered, expired and revoked sessions", async () => {
    expect(await currentUser(runtime, headers())).toBeNull();
    const first = await login();
    expect(await currentUser(runtime, headers(first.cookie.replace("session_token=", "session_token=tampered-")))).toBeNull();
    await runtime.db.documents(async (tx) => {
      for (const row of await readAuthRecords(tx, "hvSessions")) await putAuthRecord(tx, "hvSessions", { ...row, expiresAt: new Date(Date.now() - 1_000).toISOString() });
    });
    expect(await currentUser(runtime, headers(first.cookie))).toBeNull();
    const second = await login();
    const response = await request("/sign-out", {}, second.cookie);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().join(";")).toContain("Max-Age=0");
    expect(await currentUser(runtime, headers(second.cookie))).toBeNull();
    expect(await records("hvSessions")).toEqual([]);
  });

  it("requires a same-origin POST for login and logout", async () => {
    for (const requestOrigin of ["https://evil.example", "null", ""]) {
      expect((await request("/siwe/nonce", {}, "", requestOrigin)).status).toBe(403);
    }
    const { cookie } = await login();
    expect((await request("/sign-out", {}, cookie, "https://evil.example")).status).toBe(403);
    expect(await currentUser(runtime, headers(cookie))).not.toBeNull();
    expect((await request("/sign-out", undefined, cookie)).status).not.toBe(200);
  });

  it("binds each proof to the initiating browser", async () => {
    const proof = await challenge();
    const body = { message: proof.message, signature: proof.signature };
    expect((await request("/siwe/verify", body)).status).toBe(401);
    const other = await challenge();
    expect((await request("/siwe/verify", body, other.cookie)).status).toBe(401);
    expect((await request("/siwe/verify", body, proof.cookie)).status).toBe(200);
  });

  it("consumes a nonce at most once under concurrent verification", async () => {
    const proof = await challenge();
    const body = { message: proof.message, signature: proof.signature };
    const responses = await Promise.all([request("/siwe/verify", body, proof.cookie), request("/siwe/verify", body, proof.cookie)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
    expect((await request("/siwe/verify", body, proof.cookie)).status).toBe(401);
    expect(await records("hvSessions")).toHaveLength(1);
  });

  it("rejects expired server nonces even with a freshly signed message", async () => {
    const proof = await challenge();
    const row = (await records("hvAuthVerifications"))[0]!;
    expect(new Date(row.expiresAt as string).getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(new Date(row.expiresAt as string).getTime()).toBeGreaterThan(Date.now() + 299_000);
    await runtime.db.documents(async (tx) => {
      for (const row of await readAuthRecords(tx, "hvAuthVerifications")) {
        if (row.identifier === `siwe:${proof.nonce}`) await putAuthRecord(tx, "hvAuthVerifications", { ...row, expiresAt: new Date(Date.now() - 1_000).toISOString() });
      }
    });
    expect((await request("/siwe/verify", { message: proof.message, signature: proof.signature }, proof.cookie)).status).toBe(401);
  });

  it.each([
    { domain: "evil.example" },
    { uri: "https://evil.example/login" },
    { chainId: 42161 },
    { expirationTime: undefined },
    { issuedAt: new Date(Date.now() - 600_000), expirationTime: new Date(Date.now() - 300_000) },
    { issuedAt: new Date(Date.now() + 600_000), expirationTime: new Date(Date.now() + 900_000) },
    { expirationTime: new Date(Date.now() + 3_600_000) },
  ])("rejects an invalid signed SIWE field: %j", async (overrides) => {
    const proof = await challenge(overrides);
    const response = await request("/siwe/verify", { message: proof.message, signature: proof.signature }, proof.cookie);
    expect(response.status).toBe(401);
    expect(await records("hvUsers")).toEqual([]);
    expect(await records("hvSessions")).toEqual([]);
  });

  it("rejects incorrect signatures, tampered messages and malformed payloads", async () => {
    const proof = await challenge();
    const wrongSignature = await otherWallet.signMessage({ message: proof.message });
    expect((await request("/siwe/verify", { message: proof.message, signature: wrongSignature }, proof.cookie)).status).toBe(401);
    const second = await challenge();
    expect((await request("/siwe/verify", { message: second.message.replace(wallet.address, otherWallet.address), signature: second.signature }, second.cookie)).status).toBe(401);
    expect((await request("/siwe/verify", { message: 123, signature: "invalid" })).status).toBe(401);
    expect(await records("hvUsers")).toEqual([]);
  });

  it("bounds nonce issuance with Better Auth's rate limiter", async () => {
    for (let count = 0; count < 20; count++) expect((await request("/siwe/nonce", {})).status).toBe(200);
    expect((await request("/siwe/nonce", {})).status).toBe(429);
    expect(await records("hvAuthVerifications")).toHaveLength(20);
  });

  it("cleans expired sessions and verification records without deleting live state", async () => {
    const { cookie } = await login();
    const now = new Date().toISOString();
    await runtime.db.documents(async (tx) => {
      for (let index = 0; index < 120; index++) {
        const id = `expired-${index}`;
        await putAuthRecord(tx, "hvAuthVerifications", { id, identifier: id, value: "expired", createdAt: now, updatedAt: now, expiresAt: new Date(0).toISOString() });
      }
    });
    await request("/siwe/nonce", {});
    expect((await records("hvAuthVerifications")).filter((row) => row.expiresAt === new Date(0).toISOString())).toHaveLength(20);
    expect(await currentUser(runtime, headers(cookie))).not.toBeNull();
  });

  it("keeps record families isolated and enforces unique values on updates", async () => {
    const { adapter } = await runtime.auth.$context;
    const now = new Date();
    const first = await adapter.create({ model: "user", forceAllowId: true, data: { id: "11111111-1111-4111-8111-111111111111", name: "First", email: "first@example.test", emailVerified: false, createdAt: now, updatedAt: now } });
    const second = await adapter.create({ model: "user", forceAllowId: true, data: { id: "22222222-2222-4222-8222-222222222222", name: "Second", email: "second@example.test", emailVerified: false, createdAt: now, updatedAt: now } });
    await expect(adapter.update({ model: "user", where: [{ field: "id", value: second.id }], update: { email: first.email } })).rejects.toThrow("Duplicate auth email");
    expect((await records("hvUsers")).map((row) => row.email).sort()).toEqual(["first@example.test", "second@example.test"]);
    expect(await records("hvSessions")).toEqual([]);
  });

  it("removes dependent identity documents when a user is deleted", async () => {
    const { cookie } = await login();
    const identity = await currentUser(runtime, headers(cookie));
    const { adapter } = await runtime.auth.$context;
    await adapter.delete({ model: "user", where: [{ field: "id", value: identity!.id }] });
    for (const model of ["hvUsers", "hvSessions", "hvWalletAddresses", "hvAuthAccounts"]) expect(await records(model)).toEqual([]);
    expect(await currentUser(runtime, headers(cookie))).toBeNull();
  });

  it("creates identities directly without reading unrelated bearer documents and rejects concurrent duplicate IDs", async () => {
    await runtime.db.documents(async (tx) => {
      for (let index = 0; index < 10; index++) await putAuthRecord(tx, "hvSessions", {
        id: `unrelated-${index}`, token: `bearer-${index}`, userId: "another-user", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    const { adapter } = await runtime.auth.$context;
    const tracked = trackRecordReads();
    try {
      const now = new Date();
      const data = { id: "33333333-3333-4333-8333-333333333333", token: "new-token", userId: "new-user", expiresAt: new Date(now.getTime() + 60_000), createdAt: now, updatedAt: now };
      const results = await Promise.allSettled([
        adapter.create({ model: "session", forceAllowId: true, data }),
        adapter.create({ model: "session", forceAllowId: true, data }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(tracked.reads.every((key) => key === authRecordKey("hvSessions", data.id))).toBe(true);
      await expect(adapter.create({ model: "session", forceAllowId: true, data: { ...data, id: "44444444-4444-4444-8444-444444444444" } })).rejects.toThrow("Duplicate auth token");
    } finally { tracked.stop(); }
    expect(await records("hvSessions")).toHaveLength(11);
  });

  it("uses the expiry index for bounded cleanup and preserves refreshed and live bearer records", async () => {
    const now = Date.now();
    await runtime.db.documents(async (tx) => {
      for (let index = 0; index < 120; index++) await putAuthRecord(tx, "hvSessions", {
        id: `expired-${index}`, token: `expired-token-${index}`, userId: "owner", expiresAt: new Date(now - 1_000).toISOString(),
      });
      await putAuthRecord(tx, "hvSessions", { id: "live", token: "live-token", userId: "owner", expiresAt: new Date(now + 60_000).toISOString() });
      await putAuthRecord(tx, "hvSessions", { id: "refreshed", token: "refreshed-token", userId: "owner", expiresAt: new Date(now - 1_000).toISOString() });
      await putAuthRecord(tx, "hvSessions", { id: "refreshed", token: "refreshed-token", userId: "owner", expiresAt: new Date(now + 60_000).toISOString() });
      await putAuthRecord(tx, "hvSessions", { id: "boundary", token: "boundary-token", userId: "owner", expiresAt: new Date(now).toISOString() });
    });
    const tracked = trackRecordReads();
    try {
      expect(await runtime.db.documents((tx) => pruneExpiredAuthRecords(tx, "hvSessions", now, 100))).toBe(100);
      expect(tracked.reads).toHaveLength(100);
      expect(tracked.reads.every((key) => key.includes("expired-"))).toBe(true);
      expect(await runtime.db.documents((tx) => pruneExpiredAuthRecords(tx, "hvSessions", now, 100))).toBe(20);
    } finally { tracked.stop(); }
    expect((await records("hvSessions")).map((row) => row.id).sort()).toEqual(["boundary", "live", "refreshed"]);
    expect(await runtime.db.documents((tx) => pruneExpiredAuthRecords(tx, "hvSessions", now + 1, 100))).toBe(1);
    await Promise.all(Array.from({ length: 5 }, () => runtime.db.documents((tx) => putAuthRecord(tx, "hvSessions", {
      id: "raced", token: "raced-token", userId: "owner", expiresAt: new Date(now - 1).toISOString(),
    }))));
    expect(await runtime.db.documents((tx) => pruneExpiredAuthRecords(tx, "hvSessions", now, 100))).toBe(1);
  });

  it("keeps password registration disabled", async () => {
    expect((await request("/sign-up/email", { email: "test@example.com", password: "unused-password", name: "test" })).status).not.toBe(200);
    expect(await records("hvUsers")).toEqual([]);
  });

  it("uses Secure cookies on HTTPS without changing the trusted public origin", async () => {
    await runtime.close();
    runtime = await createRuntime({ ...config(), authOrigin: "https://app.example.com" });
    const response = await runtime.auth.handler(new Request("https://app.example.com/api/auth/siwe/nonce", {
      method: "POST", headers: { origin: "https://app.example.com", "content-type": "application/json", "x-hv-client-ip": ip }, body: "{}",
    }));
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().join(";");
    expect(cookie).toContain("__Host-hv_siwe=");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain("Domain=");
  });
});
