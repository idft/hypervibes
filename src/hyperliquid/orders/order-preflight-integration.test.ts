import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { HttpTransport, type InfoClient } from "@nktkas/hyperliquid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionContextService } from "../../agents/execution-context.js";
import type { SubagentRow } from "../../db/subagent-schema.js";
import { memoryFixture } from "../../memory/test-fixture.js";
import { prepareSubmit } from "./order-prepare.js";
import { preflightFingerprint } from "./order-preflight.js";
import { OrderService } from "./order-service.js";
import type { OrderInput } from "./order-contracts.js";

const market: OrderInput = { symbol: "BTC", side: "buy", order_type: "market", size: "0.001" };
const address = `0x${"ab".repeat(20)}`;

describe("read-only normalization evidence", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("normalizes without a builder, CLOIDs, exchange IDs, or generated item IDs", async () => {
    const info = {
      meta: async () => ({ universe: [{ name: "BTC", szDecimals: 5 }] }),
      allMids: async () => ({ BTC: "100000" }),
    } as unknown as InfoClient;
    const actions = await prepareSubmit(info, "", [market], undefined, new AbortController().signal, { readOnly: true });
    expect(actions[0]!.payload).not.toHaveProperty("builder");
    expect(actions[0]!.payload).toMatchObject({ orders: [{ p: "100500", s: "0.001" }] });
    if (actions[0]!.payload.kind !== "submit") throw new Error("Expected normalized submit payload");
    expect(actions[0]!.payload.orders[0]).not.toHaveProperty("c");
    expect(actions[0]!.items[0]).toMatchObject({ id: "", requestId: null, cloid: null, exchangeOid: null });
  });

  it.each([undefined, -1, 7, 1.5])("marks unavailable or unsupported venue precision %j as unknown evidence", async (szDecimals) => {
    const info = {
      meta: async () => ({ universe: [{ name: "BTC", szDecimals }] }),
      allMids: async () => ({ BTC: "100000" }),
    } as unknown as InfoClient;
    await expect(prepareSubmit(info, "", [market], undefined, new AbortController().signal, { readOnly: true })).rejects.toMatchObject({ status: 503, message: "Exchange size precision for BTC is unavailable or unsupported" });
  });

  it.each([undefined, "", "bad", "0", "-1", 100000])("reports missing or malformed venue mid %j as unknown, without persistence or signing authority", async (mid) => {
    const f = await memoryFixture();
    const authority = vi.fn(async () => { throw new Error("Preflight must not acquire authority"); });
    const service = new OrderService(f.db, new HttpTransport(), { account: async () => address, authority });
    try {
      const execution = new ExecutionContextService(f.db);
      const run = (await f.db.get<{ config: string }>("SELECT config FROM hv_subagent_runs WHERE id='run-analyst'"))!;
      vi.spyOn(execution, "resolve").mockResolvedValue({ actor: f.analyst, config: JSON.parse(run.config) as SubagentRow });
      service.installAdmission(execution);
      const handle = await service.executionHandle("agent", {} as ToolExecutionApi, context);
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { type: string };
        if (body.type === "meta") return Response.json({ universe: [{ name: "BTC", szDecimals: 5 }] });
        if (body.type === "allMids") return Response.json(mid === undefined ? {} : { BTC: mid });
        throw new Error(`Unexpected request ${body.type}`);
      }));
      const report = await service.preflight("owner", "agent", { orders: [market] }, handle);
      expect(report).toMatchObject({ status: "unknown", planFingerprint: preflightFingerprint([market]), normalizedOrders: [market], checks: expect.arrayContaining([expect.objectContaining({ code: "normalization_unavailable", status: "unknown" })]) });
      expect(report.checks.some((check) => check.code === "reduce_only_exempt")).toBe(false);
      expect(authority).not.toHaveBeenCalled();
      for (const table of ["hv_order_requests", "hv_order_actions", "hv_order_items", "hv_order_events", "hv_exchange_nonces"]) {
        expect(await f.db.get(`SELECT count(*) AS total FROM ${table}`)).toMatchObject({ total: 0 });
      }
    } finally { await service.close(); await f.close(); }
  });
});
