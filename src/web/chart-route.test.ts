import { describe, expect, it } from "vitest";
import { Route } from "../routes/_authenticated.agents.$agentId.chart.js";

const validateSearch = Route.options.validateSearch as (search: Record<string, unknown>) => { coin?: string };

describe("chart route search", () => {
  it("keeps the coin optional and ignores unrelated search fields", () => {
    expect(validateSearch({})).toEqual({});
    expect(validateSearch({ other: "ETH" })).toEqual({});
  });

  it.each(["BTC", "ETH", "1000PEPE", "FOO-BAR", "FOO_BAR"])("accepts chart instrument %s", (coin) => {
    expect(validateSearch({ coin, other: "ignored" })).toEqual({ coin });
  });

  it.each([null, 42, true, [], ["BTC"], { coin: "BTC" }, "", " ETH ", "../BTC", "<script>", "A".repeat(33)])("ignores malformed coin %j", (coin) => {
    expect(validateSearch({ coin })).toEqual({});
  });
});
