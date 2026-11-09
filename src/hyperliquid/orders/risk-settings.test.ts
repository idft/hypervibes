import { createHash } from "node:crypto";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryFixture } from "../../memory/test-fixture.js";
import { HostRiskSchema, RiskSettingsService, riskSettingsInput } from "./risk-settings.js";

const defaults = { tradingEnabled: false, allowedInstruments: null, maxOrderNotional: null, maxTotalNotional: null };
describe("per-Agent risk settings", () => {
  let f: Awaited<ReturnType<typeof memoryFixture>>;
  beforeEach(async () => { f = await memoryFixture(); });
  afterEach(async () => { vi.restoreAllMocks(); await f.close(); });
  it("defaults to disabled and keeps independent settings across reopen", async () => {
    let service = new RiskSettingsService(f.db);
    expect(await service.get("agent")).toEqual(defaults);
    const input = { tradingEnabled: true, allowedInstruments: ["BTC", "ETH"], maxOrderNotional: "100.001", maxTotalNotional: "1000" };
    expect(await service.save("agent", input)).toEqual(input);
    expect(await service.get("other")).toEqual(defaults);
    await f.reopen(); service = new RiskSettingsService(f.db);
    expect(await service.get("agent")).toEqual(input);
    expect(await service.save("agent", defaults)).toEqual(defaults);
  });
  it("observes missing settings as disabled defaults, never as unlimited policy", async () => {
    const service = new RiskSettingsService(f.db), before = Date.now();
    const result = await service.observe("agent");
    expect(Check(HostRiskSchema, result)).toBe(true);
    expect(result).toMatchObject({
      agentId: "agent", status: "missing", source: "hv_risk_settings", policyRevision: null,
      revisionKind: "content-sha256", updatedAt: null,
      tradingEnabled: { status: "configured", value: false, source: "host default: missing settings" },
      allowedInstruments: { status: "unknown", value: null },
      maxOrderNotional: { status: "unknown", value: null }, maxTotalNotional: { status: "unknown", value: null },
    });
    expect(result.observedAt).toBeGreaterThanOrEqual(before);
    expect(result.observedAt).toBeLessThanOrEqual(Date.now());
    expect(await service.get("agent")).toEqual(defaults);
    expect(await f.db.get("SELECT * FROM hv_risk_settings WHERE agent_id='agent'")).toBeUndefined();
  });
  it("preserves exact authoritative decimals, timestamps and content revisions across saves and reopen", async () => {
    let service = new RiskSettingsService(f.db);
    const input = { tradingEnabled: true, allowedInstruments: ["BTC", "ETH"], maxOrderNotional: "123456789012345678901234567890.000000000000000001", maxTotalNotional: "999999999999999999999999999999.12345678901234567890" };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    await service.save("agent", input);
    clock.mockReturnValue(2000);
    const first = await service.observe("agent");
    expect(Check(HostRiskSchema, first)).toBe(true);
    expect(first).toMatchObject({ status: "configured", observedAt: 2000, updatedAt: 1000,
      tradingEnabled: { status: "configured", value: true }, allowedInstruments: { status: "configured", value: input.allowedInstruments },
      maxOrderNotional: { status: "configured", value: input.maxOrderNotional }, maxTotalNotional: { status: "configured", value: input.maxTotalNotional },
    });
    expect(first.policyRevision).toBe(`sha256:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`);
    await service.save("agent", input);
    expect(await service.observe("agent")).toMatchObject({ updatedAt: 2000, policyRevision: first.policyRevision });
    await service.save("agent", { ...input, tradingEnabled: false });
    expect((await service.observe("agent")).policyRevision).not.toBe(first.policyRevision);
    await service.save("agent", input);
    expect((await service.observe("agent")).policyRevision).toBe(first.policyRevision);
    await f.reopen(); service = new RiskSettingsService(f.db);
    expect((await service.observe("agent")).policyRevision).toBe(first.policyRevision);
    expect((await service.observe("other")).status).toBe("missing");
  });
  it("uses unlimited only for validated stored SQL NULL and preserves explicit disabled settings", async () => {
    const service = new RiskSettingsService(f.db);
    await service.save("agent", defaults);
    const result = await service.observe("agent");
    expect(Check(HostRiskSchema, result)).toBe(true);
    expect(result).toMatchObject({ status: "configured", tradingEnabled: { status: "configured", value: false, source: "hv_risk_settings" },
      allowedInstruments: { status: "unlimited", value: null }, maxOrderNotional: { status: "unlimited", value: null }, maxTotalNotional: { status: "unlimited", value: null },
    });
    expect(result.policyRevision).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  it.each([
    { trading_enabled: 2 }, { trading_enabled: true }, { trading_enabled: undefined },
    { allowed_instruments: undefined }, { allowed_instruments: "null" }, { allowed_instruments: '"BTC"' },
    { allowed_instruments: "invalid json" }, { allowed_instruments: "[]" }, { allowed_instruments: '["BTC","BTC"]' },
    { allowed_instruments: '["BTC\\n"]' }, { allowed_instruments: '["xyz:BTC"]' },
    { max_order_notional: undefined }, { max_order_notional: "" }, { max_order_notional: 100 },
    { max_order_notional: "0" }, { max_order_notional: "1e3" }, { max_order_notional: "1\\n" },
    { max_total_notional: "NaN" }, { max_total_notional: "-1" }, { max_total_notional: "1".repeat(81) },
    { updated_at: undefined }, { updated_at: -1 }, { updated_at: 1.5 }, { updated_at: "1000" }, { updated_at: Number.MAX_SAFE_INTEGER + 1 },
  ])("does not publish malformed stored authority: %j", async (patch) => {
    vi.spyOn(f.db, "get").mockResolvedValue({ trading_enabled: 1, allowed_instruments: null, max_order_notional: null, max_total_notional: null, updated_at: 1000, ...patch });
    const result = await new RiskSettingsService(f.db).observe("agent");
    expect(Check(HostRiskSchema, result)).toBe(true);
    expect(result).toMatchObject({ status: "malformed", policyRevision: null,
      tradingEnabled: { status: "unknown", value: null }, allowedInstruments: { status: "unknown", value: null },
      maxOrderNotional: { status: "unknown", value: null }, maxTotalNotional: { status: "unknown", value: null },
    });
  });
  it("keeps read failures unknown without leaking errors or using missing-row defaults", async () => {
    vi.spyOn(f.db, "get").mockRejectedValue(new Error("private SQL failure"));
    const result = await new RiskSettingsService(f.db).observe("agent");
    expect(Check(HostRiskSchema, result)).toBe(true);
    expect(result).toMatchObject({ status: "read_failed", policyRevision: null, updatedAt: null,
      tradingEnabled: { status: "unknown", value: null }, maxOrderNotional: { status: "unknown", value: null },
    });
    expect(JSON.stringify(result)).not.toContain("private SQL failure");
  });
  it("rejects invalid observation values in the exported schema", async () => {
    const service = new RiskSettingsService(f.db);
    await service.save("agent", defaults);
    const result = await service.observe("agent");
    expect(Check(HostRiskSchema, { ...result, tradingEnabled: { ...result.tradingEnabled, status: "unlimited", value: null } })).toBe(false);
    for (const value of [100, "0", "0.00", "1e3", "1\\n", "-1", "1".repeat(81)]) {
      expect(Check(HostRiskSchema, { ...result, maxOrderNotional: { ...result.maxOrderNotional, status: "configured", value } })).toBe(false);
    }
  });
  it("notifies once for each successful save, after the transaction commits", async () => {
    let committed = false;
    const transaction = f.db.transaction.bind(f.db);
    vi.spyOn(f.db, "transaction").mockImplementation(async (callback) => {
      const result = await transaction(callback);
      committed = true;
      return result;
    });
    const changed = vi.fn((id: string) => {
      expect(committed).toBe(true);
      expect(id).toBe("agent");
    });
    const service = new RiskSettingsService(f.db, changed);
    const input = { ...defaults, tradingEnabled: true, maxOrderNotional: "100" };
    expect(await service.save("agent", input)).toEqual(input);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await service.get("agent")).toEqual(input);
    committed = false;
    await service.save("agent", input);
    expect(changed).toHaveBeenCalledTimes(2);
  });
  it("rejects invalid/duplicate symbols, nonpositive or numeric amounts and unknown fields", () => {
    for (const patch of [{ tradingEnabled: "true" }, { allowedInstruments: [] }, { allowedInstruments: ["BTC", "BTC"] }, { allowedInstruments: [" BTC"] }, { allowedInstruments: ["xyz:BTC"] }, { allowedInstruments: Array(51).fill("BTC") }, { maxOrderNotional: 100 }, { maxOrderNotional: "0" }, { maxTotalNotional: "1e3" }, { maxTotalNotional: "-100" }, { automatic: true }]) expect(() => riskSettingsInput({ ...defaults, ...patch })).toThrow();
    expect(riskSettingsInput({ ...defaults, maxOrderNotional: "", maxTotalNotional: "" })).toEqual(defaults);
  });
  it("does not save partial settings on failure or invent unknown Agent ownership", async () => {
    const changed = vi.fn();
    const service = new RiskSettingsService(f.db, changed);
    await expect(service.save("agent", { ...defaults, maxTotalNotional: "bad" })).rejects.toThrow();
    expect(await service.get("agent")).toEqual(defaults);
    await expect(service.save("foreign", defaults)).rejects.toThrow();
    for (const state of ["stopping", "stopped"]) {
      await f.db.run("UPDATE hv_agents SET state=? WHERE id='agent'", state);
      await expect(service.save("agent", defaults)).rejects.toMatchObject({ status: 409 });
    }
    expect(changed).not.toHaveBeenCalled();
  });
  it("does not notify when the database rejects a save", async () => {
    const changed = vi.fn();
    const service = new RiskSettingsService(f.db, changed);
    await service.save("agent", { ...defaults, maxOrderNotional: "100" });
    changed.mockClear();
    await f.db.exec("CREATE TEMP TRIGGER reject_risk_save BEFORE UPDATE ON hv_risk_settings BEGIN SELECT RAISE(ABORT, 'risk write failed'); END");
    await expect(service.save("agent", { ...defaults, maxOrderNotional: "200" })).rejects.toThrow("risk write failed");
    expect(changed).not.toHaveBeenCalled();
    expect(await service.get("agent")).toEqual({ ...defaults, maxOrderNotional: "100" });
  });
});
