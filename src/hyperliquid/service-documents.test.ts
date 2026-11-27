import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedDatabase } from "../db/shared-database.js";
import { openDatabase } from "../db/database.js";
import { HyperliquidService, HyperliquidSettingsDocument } from "./service.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

it("keeps encrypted signer settings isolated, detached and durable across reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hv-exchange-documents-"));
  const path = join(directory, "test.sqlite");
  let database = new SharedDatabase(openDatabase(path));
  const key = { id: "test", bytes: Buffer.from("3f".repeat(32), "hex") };
  let service = new HyperliquidService(database, key);
  cleanup.push(async () => { await service.close(); await database.close(); rmSync(directory, { recursive: true, force: true }); });
  const first = await service.storeApiWallet("first", "generate", "");
  const second = await service.storeApiWallet("second", "generate", "");
  expect(first).not.toBe(second);
  const settings = await service.settings("first");
  expect(settings?.apiWalletAddress).toBe(first);
  expect(typeof settings?.privateKeyCiphertext).toBe("string");
  if (settings) settings.apiWalletAddress = "changed-outside-transaction";
  expect((await service.settings("first"))?.apiWalletAddress).toBe(first);
  expect((await service.settings("second"))?.apiWalletAddress).toBe(second);
  expect(await service.settings("missing")).toBeUndefined();
  await database.documents(async (tx) => {
    const doc = await tx.doc(HyperliquidSettingsDocument, "first", null);
    if (doc.value) doc.value.apiWalletApprovedAt = Date.now();
  });
  const privateKey = await service.decryptSigner("first");
  expect(privateKey).toMatch(/^0x[0-9a-f]{64}$/);
  await service.close();
  await database.close();
  database = new SharedDatabase(openDatabase(path));
  service = new HyperliquidService(database, key);
  expect(await service.decryptSigner("first")).toBe(privateKey);
  expect((await service.settings("second"))?.apiWalletAddress).toBe(second);
  await expect(service.decryptSigner("second")).rejects.toThrow("approve a trading signer");
});
