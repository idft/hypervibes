import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryFixture } from "../../memory/test-fixture.js";
import { OrderDocument, OrderIndex, OrderStore, ExchangeNonce, deleteAgentOrders } from "./order-store.js";
import { RiskSettingsService } from "./risk-settings.js";

describe("order document boundaries", () => {
  let f: Awaited<ReturnType<typeof memoryFixture>>;
  beforeEach(async () => { f = await memoryFixture(); });
  afterEach(async () => { await f.close(); });
  it("isolates request families, signer nonces and risk policies across reopen", async () => {
    let store = new OrderStore(f.db);
    const first = await store.prepare("agent", "account-a", "same", "cancel_all", {}, []);
    const second = await store.prepare("other", "account-b", "same", "cancel_all", {}, []);
    expect(first.id).not.toBe(second.id);
    await store.nonce("signer-a"); await store.nonce("signer-b");
    await new RiskSettingsService(f.db).save("agent", { tradingEnabled: true, allowedInstruments: ["BTC"], maxOrderNotional: "100.01", maxTotalNotional: null });
    await f.reopen(); store = new OrderStore(f.db);
    expect((await store.request("agent", "same"))?.account).toBe("account-a");
    expect((await store.request("other", "same"))?.account).toBe("account-b");
    expect((await new RiskSettingsService(f.db).get("other")).tradingEnabled).toBe(false);
    await f.db.documents(async (tx) => {
      (await tx.doc(ExchangeNonce, "signer-a", null)).nonce = 1;
      expect((await tx.doc(ExchangeNonce, "signer-b", null)).nonce).toBeGreaterThan(1);
      expect((await tx.doc(OrderDocument, second.id, null)).request?.account).toBe("account-b");
    });
  });
  it("rolls back documents and indexes together and cascades only the deleted Agent", async () => {
    const store = new OrderStore(f.db);
    const kept = await store.prepare("other", "account-b", "kept", "cancel_all", {}, []);
    await store.prepare("agent", "account-a", "deleted", "cancel_all", {}, []);
    await expect(f.db.documents(async (tx) => {
      (await tx.doc(OrderIndex)).requests = [];
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await store.request("agent", "deleted")).toBeDefined();
    await f.db.documents((tx) => deleteAgentOrders(tx, "agent"));
    expect(await store.request("agent", "deleted")).toBeUndefined();
    expect((await store.request("other", "kept"))?.id).toBe(kept.id);
  });
});
