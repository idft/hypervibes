// @vitest-environment jsdom
import { act } from "react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test/query.js";
import { chartLayoutsQueryOptions } from "../web/chart-queries.js";
import { AgentEventsProvider } from "./agent-events.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChartLayout } from "../charts/contracts.js";
import { useChartLayouts } from "./use-chart-layouts.js";

const mocks = vi.hoisted(() => ({ create: vi.fn(), change: vi.fn(), remove: vi.fn(), list: vi.fn() }));
vi.mock("../web/charts.js", () => ({ createChartLayout: mocks.create, changeChartLayout: mocks.change, deleteChartLayout: mocks.remove, getChartLayouts: mocks.list }));
class LayoutSource extends EventTarget {
  static instances: LayoutSource[] = [];
  close = vi.fn();
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { super(); LayoutSource.instances.push(this); }
  emit(event: string, data: unknown) { this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) })); }
}
const streamUrl = (agentId: string, topics: string) => `/api/agents/${agentId}/stream?topics=${topics}`;
const fixture = (id = "first", revision = 0): ChartLayout => ({ id, revision, document: { name: id, coin: "BTC", interval: "1h", drawings: [], indicators: [], notes: "", hideDrawings: false, magnet: true }, updatedAt: revision, canUndo: revision > 0, canRedo: false, lastChange: "Saved" });

describe("SSE chart layouts", () => {
  let root: Root | undefined, container: HTMLDivElement, state: ReturnType<typeof useChartLayouts>, initial: ChartLayout[];
  let client: QueryClient, requestedCoin: string | undefined;
  function Fixture() { state = useChartLayouts("agent", ["BTC", "ETH"], requestedCoin); return null; }
  const source = () => LayoutSource.instances.at(-1)!;
  async function render() {
    if (!client.getQueryData(chartLayoutsQueryOptions("agent").queryKey)) client.setQueryData(chartLayoutsQueryOptions("agent").queryKey, initial);
    await act(async () => root!.render(<QueryClientProvider client={client}><AgentEventsProvider agentId="agent"><Fixture /></AgentEventsProvider></QueryClientProvider>));
    await act(async () => {});
  }
  async function push(layouts: ChartLayout[]) { await act(async () => source().emit("chart-layouts", layouts)); }
  beforeEach(() => {
    vi.resetAllMocks(); client = createTestQueryClient(); localStorage.clear(); LayoutSource.instances = []; vi.stubGlobal("EventSource", LayoutSource);
    requestedCoin = undefined;
    initial = [fixture()]; container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it("waits for the snapshot and applies the coin to the remembered layout with its latest revision", async () => {
    const remembered = { ...fixture("remembered", 3), document: { ...fixture().document, interval: "4h" as const, notes: "Keep these notes" } };
    initial = [fixture(), remembered]; requestedCoin = "ETH";
    localStorage.setItem("hypervibes:chart-layout:agent", remembered.id);
    mocks.change.mockResolvedValue({ ...remembered, revision: 4, document: { ...remembered.document, coin: "ETH" } });
    await render();
    expect(mocks.change).not.toHaveBeenCalled();
    await push(initial);
    expect(mocks.change).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ layoutId: remembered.id, revision: 3, action: "edit", edit: { label: "Change instrument", settings: { coin: "ETH" } } }) });
    expect(state!.layout?.document).toEqual({ ...remembered.document, coin: "ETH" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([undefined, "BTC", "UNKNOWN", "../ETH"])("does not edit for absent, unchanged or unavailable coin %s", async (coin) => {
    requestedCoin = coin; await render(); await push(initial);
    expect(mocks.change).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
    expect(state!.layout?.document.coin).toBe("BTC");
  });

  it("creates a fresh workspace directly with the requested instrument", async () => {
    initial = []; requestedCoin = "ETH";
    mocks.create.mockImplementation(async ({ data }: { data: { layoutId: string; settings: { coin: string } } }) => ({ ...fixture(data.layoutId), document: { ...fixture().document, coin: data.settings.coin } }));
    await render(); expect(mocks.create).not.toHaveBeenCalled();
    await push([]);
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ settings: { name: "My chart", coin: "ETH", interval: "1h" } }) });
    expect(state!.layout?.document.coin).toBe("ETH"); expect(mocks.change).not.toHaveBeenCalled();
  });

  it("does not repeat a failed navigation edit after SSE, rerenders or manual changes", async () => {
    requestedCoin = "ETH"; mocks.change.mockRejectedValueOnce(new Error("Chart changed elsewhere"));
    await render(); await push(initial);
    expect(state!.error).toBe("Chart changed elsewhere");
    await push([fixture("first", 2)]); await render();
    expect(mocks.change).toHaveBeenCalledTimes(1);
    mocks.change.mockResolvedValueOnce(fixture("first", 3));
    await act(async () => { await state!.change("edit", { label: "Change instrument", settings: { coin: "BTC" } }); });
    await push([fixture("first", 3)]);
    expect(mocks.change).toHaveBeenCalledTimes(2);
    expect(state!.layout?.document.coin).toBe("BTC");
  });

  it("accepts later coin navigation but does not enforce a coin after undo or layout selection", async () => {
    mocks.change.mockImplementation(async ({ data }: { data: { edit?: { settings?: { coin?: string } } } }) => ({ ...state!.layout!, revision: state!.layout!.revision + 1, document: { ...state!.layout!.document, ...data.edit?.settings } }));
    requestedCoin = "ETH"; initial = [fixture(), fixture("second")];
    await render(); await push(initial);
    expect(state!.layout?.document.coin).toBe("ETH");
    await act(async () => state!.choose("second"));
    expect(state!.layout?.document.coin).toBe("BTC"); expect(mocks.change).toHaveBeenCalledTimes(1);
    requestedCoin = undefined; await render();
    requestedCoin = "ETH"; await render();
    expect(state!.layout?.document.coin).toBe("ETH"); expect(mocks.change).toHaveBeenCalledTimes(2);
    await push([fixture(), { ...fixture("second", 2), canRedo: true }]);
    expect(state!.layout?.document.coin).toBe("BTC"); expect(mocks.change).toHaveBeenCalledTimes(2);
    requestedCoin = "BTC"; await render();
    expect(mocks.change).toHaveBeenCalledTimes(2);
  });

  it("waits for an in-flight edit before applying a new coin", async () => {
    let finish!: (value: ChartLayout) => void;
    mocks.change.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await render(); await push(initial);
    await act(async () => { void state!.change("edit", { label: "Change notes", settings: { notes: "Keep" } }); });
    requestedCoin = "ETH"; await render();
    expect(mocks.change).toHaveBeenCalledTimes(1);
    const saved = { ...fixture("first", 1), document: { ...fixture().document, notes: "Keep" } };
    mocks.change.mockResolvedValueOnce({ ...saved, revision: 2, document: { ...saved.document, coin: "ETH" } });
    await act(async () => finish(saved));
    expect(mocks.change).toHaveBeenCalledTimes(2);
    expect(mocks.change).toHaveBeenLastCalledWith({ data: expect.objectContaining({ revision: 1, edit: { label: "Change instrument", settings: { coin: "ETH" } } }) });
    expect(state!.layout?.document.notes).toBe("Keep");
  });

  it("uses one persistent subscription, makes no polling requests, and applies reconnect snapshots", async () => {
    vi.useFakeTimers(); const interval = vi.spyOn(window, "setInterval");
    await render(); await push(initial);
    expect(source().url).toBe(streamUrl("agent", "chart-layouts"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(interval).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled();
    await render(); expect(LayoutSource.instances).toHaveLength(1);
    const remote = fixture("other-tab", 5); await push([remote]);
    expect(state!.layouts).toEqual([remote]); expect(state!.layout).toEqual(remote);
    await act(async () => source().onerror?.());
    expect(state!.error).toContain("Reconnecting");
    const latest = { ...remote, revision: 6, document: { ...remote.document, notes: "Edited while offline" } };
    await push([latest]);
    expect(state!.layout).toEqual(latest); expect(state!.error).toBe("");
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("renders without Web Crypto and reports create and edit UUID failures through mutation state", async () => {
    vi.stubGlobal("crypto", undefined);
    await render(); await push(initial);
    await act(async () => { await state!.create("New"); });
    expect(state!.error).toContain("Web Crypto is unavailable");
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => { await state!.change("edit", { label: "My edit" }); });
    expect(state!.error).toContain("Web Crypto is unavailable");
    expect(mocks.change).not.toHaveBeenCalled();
    expect(state!.pending).toBe(false);
    vi.unstubAllGlobals(); vi.stubGlobal("EventSource", LayoutSource);
    mocks.change.mockResolvedValue(fixture("first", 1));
    await act(async () => { await state!.change("edit", { label: "My edit" }); });
    expect(mocks.change).toHaveBeenCalledOnce();
  });

  it("uses valid HTTP UUIDs and keeps them across mutation retries", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    client.setDefaultOptions({ ...client.getDefaultOptions(), mutations: { retry: 1, retryDelay: 0 } });
    mocks.create.mockRejectedValueOnce(new Error("Lost response")).mockResolvedValueOnce(fixture("created"));
    mocks.change.mockRejectedValueOnce(new Error("Lost response")).mockResolvedValueOnce(fixture("created", 1));
    await render(); await push(initial);
    await act(async () => { await state!.create("New"); });
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create.mock.calls[0]![0]).toEqual(mocks.create.mock.calls[1]![0]);
    expect(mocks.create.mock.calls[0]![0].data.layoutId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await act(async () => { await state!.change("edit", { label: "My edit" }); });
    expect(mocks.change).toHaveBeenCalledTimes(2);
    expect(mocks.change.mock.calls[0]![0]).toEqual(mocks.change.mock.calls[1]![0]);
    expect(mocks.change.mock.calls[0]![0].data.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("keeps a newer streamed revision when an older mutation response arrives", async () => {
    let finish!: (value: unknown) => void;
    mocks.change.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await render(); await push(initial);
    await act(async () => { void state!.change("edit", { label: "My edit", settings: { notes: "Mine" } }); });
    expect(state!.pending).toBe(true);
    const latest = fixture("first", 2); await push([latest]);
    await act(async () => finish(fixture("first", 1)));
    expect(state!.layout).toEqual(latest); expect(state!.pending).toBe(false);
  });

  it("accepts a newer committed response despite an older SSE update and allows the next edit immediately", async () => {
    let finish!: (value: unknown) => void;
    mocks.change.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await render(); await push(initial);
    await act(async () => { void state!.change("edit", { label: "First move" }); });
    await push([fixture("first", 0)]);
    await act(async () => finish(fixture("first", 1)));
    expect(state!.layout?.revision).toBe(1); expect(state!.pending).toBe(false);
    mocks.change.mockResolvedValueOnce(fixture("first", 2));
    await act(async () => { await state!.change("edit", { label: "Second move" }); });
    expect(mocks.change).toHaveBeenLastCalledWith({ data: expect.objectContaining({ revision: 1 }) });
    expect(state!.layout?.revision).toBe(2);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("does not downgrade a committed layout when an older SSE frame arrives late", async () => {
    mocks.change.mockResolvedValueOnce(fixture("first", 1));
    await render(); await push(initial);
    await act(async () => { await state!.change("edit", { label: "Move" }); });
    await push([fixture("first", 0), fixture("other", 2)]);
    expect(state!.layouts).toEqual([fixture("first", 1), fixture("other", 2)]);
    expect(client.getQueryData(chartLayoutsQueryOptions("agent").queryKey)).toEqual(state!.layouts);
    await push([fixture("first", 2), fixture("other", 3)]);
    expect(state!.layout?.revision).toBe(2);
    await push([fixture("other", 3)]);
    expect(state!.layouts).toEqual([fixture("other", 3)]);
  });

  it("does not resurrect a remotely deleted layout when a mutation returns late", async () => {
    let finish!: (value: unknown) => void;
    mocks.change.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await render(); await push(initial);
    await act(async () => { void state!.change("edit", { label: "My edit" }); });
    await push([]);
    await act(async () => finish(fixture("first", 1)));
    expect(state!.layouts).toEqual([]); expect(mocks.create).not.toHaveBeenCalled();
    expect(client.getQueryData(chartLayoutsQueryOptions("agent").queryKey)).toEqual([]);
  });

  it("does not restore a newly created layout deleted before its response arrives", async () => {
    let finish!: (value: unknown) => void;
    mocks.create.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await render(); await push(initial);
    await act(async () => { void state!.create("New", false, "new"); });
    await push([fixture("new"), ...initial]); await push(initial);
    await act(async () => finish(fixture("new")));
    expect(state!.layouts).toEqual(initial); expect(state!.layout).toEqual(initial[0]);
  });

  it("waits for the initial authoritative snapshot before creating a default layout", async () => {
    initial = []; await render();
    expect(state!.ready).toBe(false); expect(mocks.create).not.toHaveBeenCalled();
    await push([fixture("created-in-another-tab")]);
    expect(state!.ready).toBe(true); expect(mocks.create).not.toHaveBeenCalled();
  });

  it("initializes an empty workspace once and remembers the chosen layout", async () => {
    mocks.create.mockResolvedValue(fixture("default"));
    initial = []; await render(); await push([]);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(state!.layout?.id).toBe("default");
    expect(localStorage.getItem("hypervibes:chart-layout:agent")).toBe("default");
    await push([fixture("default")]); await push([]);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("preserves save errors while reconciling conflicts through SSE, without a GET or retry", async () => {
    mocks.change.mockRejectedValue(new Error("Chart changed elsewhere"));
    await render(); await push(initial);
    await act(async () => { await state!.change("edit", { label: "My edit" }); });
    const latest = fixture("first", 3); await push([latest]);
    expect(state!.layout).toEqual(latest); expect(state!.error).toBe("Chart changed elsewhere");
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.change).toHaveBeenCalledTimes(1);
  });

  it("closes on navigation and expired sessions, and reports terminal stream errors", async () => {
    await render(); await push(initial);
    await act(async () => source().emit("unavailable", { message: "Connection interrupted" }));
    expect(state!.error).toBe("Connection interrupted");
    await push(initial); expect(state!.error).toBe("");
    const location = window.location;
    vi.spyOn(window, "location", "get").mockReturnValue({ ...location, assign: vi.fn() } as unknown as Location);
    await act(async () => source().emit("unauthorized", {}));
    expect(source().close).toHaveBeenCalled(); expect(window.location.assign).toHaveBeenCalledWith("/login");
    await act(async () => source().emit("stream-error", { topic: "chart-layouts", message: "Reload the page" }));
    expect(state!.error).toBe("Reload the page");
    const closed = source();
    await act(async () => root!.unmount()); root = undefined;
    expect(closed.close).toHaveBeenCalled();
    closed.emit("chart-layouts", [fixture("ignored-after-unmount")]);
    expect(state!.layouts).toEqual(initial);
  });
});
