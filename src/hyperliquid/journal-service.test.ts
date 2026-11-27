import { copyDocumentValue } from "../db/document-value.js";
import { journalAccount, journalRows, journalSyncs } from "./journal-documents.js";
import { insertAgent } from "../db/agent-schema.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.js";
import { applicationDatabase, SharedDatabase } from "../db/shared-database.js";
import { JournalService, type HistoryFetcher, type JournalFeedEvents } from "./journal-service.js";
import { fillEvent, type JournalEvent } from "./journal-model.js";
import { HyperliquidService } from "./service.js";
import type { BalanceHistory } from "./agent-dashboard.js";

const account = `0x${"12".repeat(20)}`;
const otherAccount = `0x${"34".repeat(20)}`;
const signal = () => new AbortController().signal;
function deposit(id: number, delta = "1"): JournalEvent {
  return { id: `deposit-${id}`, time: id, kind: "ledger", type: "deposit", symbol: "USDC", fee: null, pnl: null, delta, fill: null, raw: { id } };
}
function fill(tid: number, startPosition = "0", side: "B" | "A" = "B") {
  return fillEvent({ coin: "BTC", hash: `0x${tid}`, tid, oid: tid, time: tid, side, sz: "1", px: "100", startPosition, fee: "0.1", feeToken: "USDC", closedPnl: side === "A" ? "10" : "0", dir: "", crossed: false, twapId: null });
}

describe("durable account journal", () => {
  let directory: string;
  let db: SharedDatabase;
  let drain: () => Promise<void>;
  let journal: JournalService;
  let rows: JournalEvent[];
  let fetcher: ReturnType<typeof vi.fn<HistoryFetcher>>;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-journal-"));
    const connection = openDatabase(join(directory, "app.sqlite"));
    db = new SharedDatabase(connection);
    const commit = db.documents.bind(db);
    drain = () => commit(async () => {});
    rows = [];
    fetcher = vi.fn(async (_account, stream, start, end) => rows.filter((e) => e.kind === stream && e.time >= start && e.time <= end).slice(0, 500));
    journal = new JournalService(db, fetcher);
  });
  afterEach(async () => { await journal.close(); await db.close(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

  const settle = async () => { for (let i = 0; i < 20; i++) await drain(); };

  it("shares initial history and event refreshes, without five-second discovery reads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(40 * 86_400_000 + 123_456);
    rows = [deposit(Date.now() - 1000, "100")];
    await journal.syncAccount(account, signal());
    const transaction = vi.spyOn(db, "documents");
    const first = vi.fn<(history: BalanceHistory | null) => void>();
    const second = vi.fn<(history: BalanceHistory | null) => void>();
    const stopFirst = journal.watchBalanceHistory(account.toUpperCase(), first);
    const stopSecond = journal.watchBalanceHistory(account, second);
    await settle();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(first.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("100");
    expect(second.mock.lastCall?.[0]).toEqual(first.mock.lastCall?.[0]);
    transaction.mockClear(); first.mockClear(); second.mockClear();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(transaction).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
    await journal.ingest(otherAccount, "ledger", [deposit(1)]);
    await journal.project(otherAccount);
    await settle();
    expect(first).not.toHaveBeenCalled();
    const closing = { ...fill(99, "1", "A"), time: Date.now() };
    await journal.ingest(account, "fill", [closing]);
    await journal.project(account);
    await settle();
    expect(first.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("109.9");
    expect(first.mock.lastCall?.[0]?.month.at(-1)?.balance).toBe("109.9");
    const count = first.mock.calls.length;
    await journal.ingest(account, "fill", [closing]);
    await journal.project(account);
    await settle();
    expect(first).toHaveBeenCalledTimes(count);
    await stopFirst(); await stopSecond();
    transaction.mockClear();
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("updates funding, transfers, unknown balances and sync availability without a fill", async () => {
    rows = [deposit(1, "100")];
    await journal.syncAccount(account, signal(), 100);
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await settle();
    await journal.ingest(account, "funding", [{ ...deposit(2, "-0.25"), kind: "funding" }]);
    await journal.project(account); await settle();
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("99.75");
    await journal.ingest(account, "ledger", [deposit(3, "20")]);
    await journal.project(account); await settle();
    expect(updates.mock.lastCall?.[0]?.month.at(-1)?.balance).toBe("119.75");
    fetcher.mockRejectedValue(new Error("offline"));
    await journal.syncAccount(account, signal(), 100); await settle();
    expect(updates.mock.lastCall?.[0]).toBeNull();
    fetcher.mockResolvedValue([]);
    await journal.syncAccount(account, signal(), 100); await settle();
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("119.75");
    await journal.ingest(account, "ledger", [{ ...deposit(4), delta: null }]);
    await journal.project(account); await settle();
    expect(updates.mock.lastCall?.[0]).toBeNull();
    await stop();
  });

  it("drains commits racing with initial attachment and an in-flight history read", async () => {
    await journal.syncAccount(account, signal(), 100);
    const original = db.documents.bind(db);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let read: () => void = () => {};
    const reading = new Promise<void>((resolve) => { read = resolve; });
    vi.spyOn(db, "documents").mockImplementationOnce(async (callback) => {
      const result = await original(callback);
      read(); await gate;
      return result;
    });
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await reading;
    await journal.ingest(account, "ledger", [deposit(1, "100")]);
    await journal.project(account);
    await journal.ingest(account, "ledger", [deposit(2, "20")]);
    await journal.project(account);
    release(); await settle();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("120");
    await stop();
  });

  it("refreshes exact rolling sample and baseline crossings, including late timer delivery", async () => {
    vi.useFakeTimers();
    const hour = 3_600_000, day = 24 * hour, now = 40 * day;
    vi.setSystemTime(now);
    // Neither crossing is on a wall-clock hour/day boundary.
    rows = [deposit(1, "100"), deposit(now - day + 1234, "10"), deposit(now - 30 * day + 2345, "20")];
    await journal.syncAccount(account, signal());
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await settle();
    expect(updates.mock.lastCall?.[0]?.day[0]?.balance).toBe("120");
    expect(updates.mock.lastCall?.[0]?.month[0]?.balance).toBe("100");
    await vi.advanceTimersByTimeAsync(1234); await settle();
    expect(updates.mock.lastCall?.[0]?.day[0]?.balance).toBe("130");
    await vi.advanceTimersByTimeAsync(1111); await settle();
    expect(updates.mock.lastCall?.[0]?.month[0]?.balance).toBe("120");
    vi.setSystemTime(now + 3 * day);
    await vi.advanceTimersByTimeAsync(day - 1111); await settle();
    expect(updates.mock.lastCall?.[0]).toEqual(await journal.balanceHistory(account));
    await stop();
  });

  it("announces initial sync completion and recovers from refresh failure only on a later change", async () => {
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await settle();
    expect(updates.mock.lastCall?.[0]).toBeNull();
    await journal.syncAccount(account, signal(), 100); await settle();
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("0");
    await stop();
    vi.spyOn(db, "documents").mockRejectedValueOnce(new Error("read failed"));
    const recover = journal.watchBalanceHistory(account, updates);
    await settle();
    expect(updates.mock.lastCall?.[0]).toBeNull();
    const calls = updates.mock.calls.length;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(updates).toHaveBeenCalledTimes(calls);
    await journal.ingest(account, "ledger", [deposit(1, "10")]);
    await journal.project(account); await settle();
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("10");
    await recover();
  });

  it("settles an aborted initial read and service shutdown without late publications", async () => {
    await journal.syncAccount(account, signal(), 100);
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await stop();
    expect(updates).not.toHaveBeenCalled();
    const next = journal.watchBalanceHistory(account, updates);
    await journal.close();
    await next.ready;
    expect(updates).not.toHaveBeenCalled();
    await next();
  });

  it("paginates chart fills by stable time/identity, scoped to account, instrument and candle range", async () => {
    const fills = Array.from({ length: 505 }, (_, index) => ({ ...fill(index + 1), time: 100 }));
    await journal.ingest(account, "fill", [...fills, { ...fill(600), time: 99 }, { ...fill(601), time: 200 }, { ...fill(602), time: 150, symbol: "ETH" }]);
    await journal.ingest(otherAccount, "fill", [fill(700)]);
    const first = await journal.chartFills(account.toUpperCase(), "BTC", { from: 100, to: 200 });
    expect(first.fills).toHaveLength(500);
    expect(first.fills.every((row) => row.time === 100 && row.side === "Buy" && row.price === "100")).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    expect(first.sync).toBeNull();
    const second = await journal.chartFills(account, "BTC", { from: 100, to: 200, cursor: first.nextCursor! });
    expect(second.fills).toHaveLength(5); expect(second.nextCursor).toBeNull();
    expect(new Set([...first.fills, ...second.fills].map((row) => row.id)).size).toBe(505);
    expect(Object.keys(first.fills[0]!).sort()).toEqual(["id", "price", "side", "size", "time"]);
    expect((await journal.chartFills(account, "ETH", { from: 100, to: 200 })).fills).toHaveLength(1);
    await expect(journal.chartFills(account, "BTC", { from: 200, to: 100 })).rejects.toThrow("range");
    await db.documents(async (tx) => { (await journalAccount(tx, account)).history_limited = 1; });
    expect((await journal.chartFills(account, "BTC", { from: 100, to: 200 })).historyLimited).toBe(true);
  });
  it("returns one historical marker for a flip, preserves decimal strings and reflects subsequent journal ingestion", async () => {
    const sell = { ...fill(2, "1", "A"), fill: { ...fill(2, "1", "A").fill!, price: "100.00000001", size: "2.00000001" } };
    rows = [fill(1), sell];
    await journal.syncAccount(account, signal(), 10);
    const page = await journal.chartFills(account, "BTC", { from: 0, to: 20 });
    expect(page.fills).toHaveLength(2);
    expect(page.fills[0]).toMatchObject({ side: "Sell", price: "100.00000001", size: "2.00000001" });
    expect(page.sync).toEqual({ updatedAt: 10, error: null });
    await journal.ingest(account, "fill", [fill(11)]);
    expect((await journal.chartFills(account, "BTC", { from: 0, to: 20 })).fills).toHaveLength(3);
    fetcher.mockRejectedValue(new Error("offline"));
    await journal.syncAccount(account, signal(), 20);
    expect((await journal.chartFills(account, "BTC", { from: 0, to: 20 })).sync?.error).toBeTruthy();
  });

  it("samples rolling balance windows with a carried baseline, exact changes and quiet periods", async () => {
    const day = 86_400_000;
    const now = 40 * day;
    rows = [deposit(1, "1000.00000001"), deposit(now - 2 * day, "-10"), deposit(now - 3_600_000, "0.00000002")];
    await journal.syncAccount(account, signal(), now);
    const history = (await journal.balanceHistory(account.toUpperCase(), now))!;
    expect(history.day).toHaveLength(25);
    expect(history.month).toHaveLength(31);
    expect(history.month[0]).toEqual({ time: now - 30 * day, balance: "1000.00000001" });
    expect(history.day[0]?.balance).toBe("990.00000001");
    expect(history.day.at(-1)).toEqual({ time: now, balance: "990.00000003" });
    expect(history.day.at(-2)?.balance).toBe("990.00000003");
    expect(history.month.at(-1)?.balance).toBe("990.00000003");
    expect(await journal.balanceHistory(otherAccount, now)).toBeNull();
  });
  it("charts complete empty history as flat and withholds incomplete or unknown balances", async () => {
    expect(await journal.balanceHistory(account, 100)).toBeNull();
    await journal.syncAccount(account, signal(), 100);
    expect((await journal.balanceHistory(account, 100))?.day.every((p) => p.balance === "0")).toBe(true);
    await journal.ingest(account, "ledger", [deposit(1)]);
    expect(await journal.balanceHistory(account, 100)).toBeNull();
    await journal.project(account);
    expect(await journal.balanceHistory(account, 100)).not.toBeNull();
    await db.documents(async (tx) => { (await journalAccount(tx, account)).history_limited = 1; });
    expect(await journal.balanceHistory(account, 100)).toBeNull();
    await db.documents(async (tx) => { (await journalAccount(tx, account)).history_limited = 0; });
    await journal.ingest(account, "ledger", [{ ...deposit(2), delta: null }]);
    await journal.project(account);
    expect(await journal.balanceHistory(account, 100)).toBeNull();
    fetcher.mockRejectedValue(new Error("offline"));
    await journal.syncAccount(otherAccount, signal(), 100);
    expect(await journal.balanceHistory(otherAccount, 100)).toBeNull();
  });

  it("catches up stale HTTP cursors once for concurrent reviews without advancing them on pushes", async () => {
    await journal.syncAccount(account, signal(), 1000);
    await journal.ingest(account, "fill", [fill(1500)]);
    await journal.project(account);
    expect(await db.documents(async (tx) => (await journalSyncs(tx, account)).map(({ cursor }) => ({ cursor })))).toEqual([{ cursor: 1000 }, { cursor: 1000 }, { cursor: 1000 }]);
    fetcher.mockClear(); rows = [fill(1500)];
    const [first, second] = await Promise.all([journal.ensureThrough(account, 1999), journal.ensureThrough(account, 1999)]);
    expect(first).toMatchObject({ attempted: true, limitation: null });
    expect(second).toMatchObject({ attempted: true, limitation: null });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect((await db.documents(async (tx) => copyDocumentValue(await journalSyncs(tx, account)))).every((row) => row.cursor >= 1999)).toBe(true);
    expect(await journal.ensureThrough(account, 1999)).toMatchObject({ attempted: false });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it("retains readable evidence and explicit sync errors after failed catch-up", async () => {
    await journal.syncAccount(account, signal(), 1000);
    rows = [deposit(1)]; await journal.ingest(account, "ledger", rows);
    fetcher.mockRejectedValue(new Error("offline"));
    await journal.ensureThrough(account, 1999);
    expect((await journal.page(account, "activity", 1)).activity).toHaveLength(1);
    expect((await db.documents(async (tx) => copyDocumentValue(await journalSyncs(tx, account)))).every((row) => row.cursor === 1000 && row.error?.includes("failed"))).toBe(true);
  });
  it("bounds catch-up to twenty seconds and rejects future review boundaries", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBe(20_000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("deadline")), ms);
      return controller.signal;
    });
    expect(await journal.ensureThrough(account, Date.now() + 1)).toMatchObject({ attempted: false, limitation: expect.stringContaining("future") });
    fetcher.mockImplementation(async (_account, _stream, _start, _end, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      if (signal.aborted) reject(signal.reason);
    }));
    const pending = journal.ensureThrough(account, Date.now());
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pending).toMatchObject({ attempted: true, limitation: expect.stringContaining("deadline") });
  });

  it("backfills every page, checkpoints empty streams and deduplicates overlapping imports", async () => {
    rows = Array.from({ length: 1100 }, (_, n) => deposit(n + 1));
    await journal.syncAccount(account, signal(), 1200);
    const page = await journal.page(account, "activity", 2);
    expect(page).toMatchObject({ total: 1100, pages: 44, page: 2, pending: false });
    expect(page.activity[0]?.balance).toBe("1075");
    expect(page.sync).toHaveLength(3);
    expect(page.sync.every((s) => s.cursor === 1200 && s.updated_at === 1200 && s.error === null)).toBe(true);
    expect(fetcher.mock.calls.length).toBeGreaterThan(3);
    await journal.syncAccount(account, signal(), 1300);
    expect((await journal.page(account, "activity", 1)).total).toBe(1100);
  });
  it("rebuilds corrected and late history, retaining notes and stable trade identities", async () => {
    rows = [deposit(1, "1000"), fill(2), fill(3, "1", "A")];
    await journal.syncAccount(account, signal(), 10);
    const trade = (await journal.page(account, "trades", 1)).trades[0]!;
    expect(trade).toMatchObject({ status: "closed", grossPnl: "10", fees: "0.2", net: "9.8" });
    await journal.addNote(account, trade.id, "owner", "Entry rationale");
    await journal.addNote(account, rows[0]!.id, "owner", "Deposit");
    rows[0] = deposit(1, "2000");
    rows.push({ ...deposit(4, "-0.25"), id: "funding-4", kind: "funding", symbol: "BTC", time: 2, type: "funding" });
    await journal.syncAccount(account, signal(), 20);
    expect((await journal.page(account, "trades", 1)).trades[0]).toMatchObject({ id: trade.id, funding: "-0.25", net: "9.55", noteCount: 1 });
    expect((await journal.notes(account, trade.id))[0]?.body).toBe("Entry rationale");
    expect((await journal.page(account, "activity", 1)).activity[0]?.balance).toBe("2009.55");
    // An earlier opening changes the cycle identity. Old note targets survive.
    rows.push({ ...fill(0), time: 0 });
    rows[1] = fill(2, "1"); rows[2] = fill(3, "2", "A");
    await journal.syncAccount(account, signal(), 30);
    expect((await journal.page(account, "trades", 1)).trades.some((t) => t.id === trade.id)).toBe(false);
    expect((await journal.notes(account, trade.id))[0]?.body).toBe("Entry rationale");
  });
  it("persists a conservative coverage warning when the initial import reaches the exchange retention limit", async () => {
    rows = Array.from({ length: 10_000 }, (_, n) => ({ ...deposit(n + 1), kind: "fill" as const }));
    await journal.syncAccount(account, signal(), 10_001);
    expect(await journal.page(account, "activity", 1)).toMatchObject({ total: 10_000, historyLimited: true });
    expect((await journal.page(account, "activity", 1)).activity.every((e) => e.balance === null)).toBe(true);
    await journal.close(); journal = new JournalService(db, fetcher);
    expect((await journal.page(account, "activity", 1)).historyLimited).toBe(true);
  }, 240_000);
  it("propagates unknown cash impact across full-history pagination", async () => {
    rows = Array.from({ length: 55 }, (_, n) => deposit(n + 1));
    rows[4] = { ...deposit(5), delta: null, type: "unknown" };
    await journal.syncAccount(account, signal(), 100);
    const newest = await journal.page(account, "activity", 1);
    expect(newest.activity.every((e) => e.balance === null)).toBe(true);
    const oldest = await journal.page(account, "activity", 3);
    expect(oldest.activity.map((e) => e.balance)).toEqual([null, "4", "3", "2", "1"]);
  });
  it("retries stream failures without erasing history or advancing failed cursors", async () => {
    rows = [deposit(1), fill(2)];
    fetcher.mockImplementation(async (_a, stream) => { if (stream === "ledger") throw new Error("offline"); return rows.filter((e) => e.kind === stream); });
    await journal.syncAccount(account, signal(), 10);
    let page = await journal.page(account, "trades", 1);
    expect(page.sync.find((s) => s.stream === "ledger")).toMatchObject({ cursor: 0, updated_at: null, error: expect.stringContaining("failed") });
    expect(page.trades[0]?.net).toBeNull();
    fetcher.mockImplementation(async (_a, stream) => rows.filter((e) => e.kind === stream));
    await journal.syncAccount(account, signal(), 20);
    page = await journal.page(account, "trades", 1);
    expect(page.sync.every((s) => s.error === null)).toBe(true);
    expect(page.trades[0]?.net).toBe("-0.1");
  });
  it("refuses to skip saturated timestamp ties and keeps available source records", async () => {
    rows = Array.from({ length: 500 }, (_, n) => ({ ...deposit(n), time: 5 }));
    await journal.syncAccount(account, signal(), 10);
    const page = await journal.page(account, "activity", 1);
    expect(page.total).toBe(500);
    expect(page.sync.find((s) => s.stream === "ledger")?.error).toContain("one timestamp");
    expect(page.activity[0]?.balance).toBeNull();
  });
  it("does not publish an old projection over a concurrent source revision", async () => {
    await journal.syncAccount(account, signal(), 100);
    const updates = vi.fn<(history: BalanceHistory | null) => void>();
    const stop = journal.watchBalanceHistory(account, updates);
    await settle(); updates.mockClear();
    await journal.ingest(account, "fill", [fill(1)], 1);
    const projection = journal.project(account);
    await journal.ingest(account, "fill", [fill(2, "1", "A")], 2);
    await projection;
    expect((await journal.page(account, "trades", 1)).pending).toBe(true);
    await settle();
    expect(updates.mock.calls.every(([history]) => history === null)).toBe(true);
    await journal.project(account);
    expect((await journal.page(account, "trades", 1))).toMatchObject({ pending: false, total: 1 });
    expect((await journal.page(account, "trades", 1)).trades[0]?.status).toBe("closed");
    await settle();
    expect(updates.mock.lastCall?.[0]?.day.at(-1)?.balance).toBe("9.8");
    await stop();
  });
  it("pages the timeline through an ordered account index rather than sorting full history", async () => {
    await journal.ingest(account, "ledger", Array.from({ length: 60 }, (_, i) => deposit(i)));
    const page = await journal.page(account, "activity", 2);
    expect(page).toMatchObject({ total: 60, page: 2, pages: 3 });
    expect(page.activity.map((row) => row.time)).toEqual(Array.from({ length: 25 }, (_, i) => 34 - i));
  });
  it("reopens representative account history and hydrates only a selected page", async () => {
    const history = Array.from({ length: 1200 }, (_, i) => deposit(i * 3_600_000, "1"));
    await journal.ingest(account, "ledger", history, 1200 * 3_600_000);
    await journal.ingest(otherAccount, "ledger", [deposit(0, "999")]);
    await journal.addNote(account, history[0]!.id, "owner", "durable");
    await journal.close(); await db.close();
    db = new SharedDatabase(openDatabase(join(directory, "app.sqlite")));
    journal = new JournalService(db, fetcher);
    expect((await journal.page(account, "activity", 48))).toMatchObject({ total: 1200, pages: 48, pending: true });
    await journal.project(account);
    expect((await journal.page(account, "activity", 48))).toMatchObject({ pending: false });
    expect((await journal.notes(account, history[0]!.id))[0]?.body).toBe("durable");
    expect((await journal.page(otherAccount, "activity", 1)).total).toBe(1);
    let hydrated = 0;
    const page = await db.documents(async (tx) => {
      const observed = new Proxy(tx, { get(target, property) {
        if (property !== "doc") return Reflect.get(target, property, target);
        return (...args: Parameters<typeof tx.doc>) => {
          if (args[0].definition.kind === "hv.journal.entry") hydrated++;
          return Reflect.apply(target.doc, target, args);
        };
      } });
      return copyDocumentValue(await journalRows(observed, account, (row) => row.kind !== "trade", { descending: true, offset: 1175, limit: 25 }));
    });
    expect(hydrated).toBe(25);
    expect(page.total).toBe(1200);
    expect(page.rows.at(-1)?.id).toBe(history[0]!.id);
    expect(await journal.ingest(account, "ledger", history)).toBe(false);
  }, 240_000);
  it("recovers a committed import whose projection was interrupted", async () => {
    await journal.ingest(account, "fill", [fill(2)], 10);
    expect((await journal.page(account, "trades", 1)).pending).toBe(true);
    await journal.close();
    journal = new JournalService(db, fetcher);
    await journal.syncAccount(account, signal(), 20);
    expect((await journal.page(account, "trades", 1))).toMatchObject({ total: 1, pending: false });
  });
  it("scopes reads and notes to the owned Agent and linked account", async () => {
    rows = [deposit(1)]; await journal.syncAccount(account, signal(), 10);
    const id = randomUUID(); const otherId = randomUUID(); const unlinked = randomUUID();
    for (const [agent, owner, address] of [[id, "owner", account], [otherId, "other", otherAccount], [unlinked, "owner", null]]) {
      await db.documents((tx) => insertAgent(tx, { id: agent!, userId: owner!, name: "A", creationRequestId: agent!, tradingAccountAddress: address ?? null, createdAt: 0, updatedAt: 0, state: "ready", enabled: true, conversationId: null, initialProvider: null, initialModelId: null, error: null }));
    }
    const service = new HyperliquidService(applicationDatabase(db), undefined, undefined, undefined, journal);
    const chartFills = vi.spyOn(journal, "chartFills");
    await expect(service.chartFills("other", id, "BTC", { from: 0, to: 100 })).rejects.toMatchObject({ status: 404 });
    expect(chartFills).not.toHaveBeenCalled();
    await expect(service.chartFills("owner", unlinked, "BTC", { from: 0, to: 100 })).rejects.toMatchObject({ status: 409 });
    expect(chartFills).not.toHaveBeenCalled();
    await service.chartFills("owner", id, "BTC", { from: 0, to: 100 });
    expect(chartFills).toHaveBeenCalledWith(account, "BTC", { from: 0, to: 100 });
    await expect(service.agentJournal("other", id, "activity", 1)).rejects.toMatchObject({ status: 404 });
    await expect(service.journalNotes("other", otherId, "deposit-1")).rejects.toThrow("not found");
    await expect(service.addJournalNote("other", otherId, "deposit-1", "cross-account")).rejects.toThrow("not found");
    await service.addJournalNote("owner", id, "deposit-1", " scoped ");
    expect((await service.journalNotes("owner", id, "deposit-1"))[0]).toMatchObject({ body: "scoped", authorId: "owner" });
    await expect(service.agentJournal("owner", unlinked, "activity", 1)).rejects.toMatchObject({ status: 409 });
    await expect(service.addJournalNote("owner", id, "deposit-1", "   ")).rejects.toThrow("1–4000");
    await expect(service.addJournalNote("owner", id, "deposit-1", "x".repeat(4001))).rejects.toThrow("1–4000");
  });
  it("runs one backend worker per account without UI subscribers, and aborts on removal/close", async () => {
    rows = [deposit(1)];
    journal.reconcile([account, account]);
    await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).total).toBe(1));
    expect(fetcher.mock.calls.filter((c) => c[1] === "ledger")).toHaveLength(1);
    journal.reconcile([]);
    await journal.close();
    expect(fetcher.mock.calls.every((c) => c[4].aborted)).toBe(true);
  });
  it("ingests pushed events and catch-up scans without any idle polling", async () => {
    rows = [deposit(1)];
    const feeds = new Map<string, JournalFeedEvents>();
    journal = new JournalService(db, fetcher, undefined, (address, events) => {
      feeds.set(address, events);
      return { close: async () => { feeds.delete(address); } };
    });
    journal.reconcile([account]);
    await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).total).toBe(1));
    await vi.waitFor(() => expect(feeds.size).toBe(1));
    const events = feeds.get(account)!;
    // Pushed events are ingested and projected without any HTTP fetch.
    const calls = fetcher.mock.calls.length;
    events.push("ledger", [deposit(2), deposit(3)]);
    await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).total).toBe(3));
    expect(fetcher.mock.calls.length).toBe(calls);
    // A reconnect runs one incremental catch-up per stream, then stays idle.
    events.connected();
    await vi.waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(calls + 3));
    const afterCatchUp = fetcher.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fetcher.mock.calls.length).toBe(afterCatchUp);
  });
  it("never resynchronizes while idle; only the daily repair scan refetches", async () => {
    vi.useFakeTimers();
    try {
      rows = [deposit(1)];
      journal.reconcile([account]);
      await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).total).toBe(1));
      const calls = fetcher.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3600_000);
      expect(fetcher.mock.calls.length).toBe(calls);
      await vi.advanceTimersByTimeAsync(24 * 3600_000);
      expect(fetcher.mock.calls.length).toBeGreaterThan(calls);
    } finally { vi.useRealTimers(); }
  });
  it("retries a failing initial backfill until it succeeds, then subscribes", async () => {
    vi.useFakeTimers();
    try {
      rows = [deposit(1)];
      const feeds = new Map<string, JournalFeedEvents>();
      journal = new JournalService(db, fetcher, undefined, (address, events) => {
        feeds.set(address, events);
        return { close: async () => { feeds.delete(address); } };
      });
      let offline = true;
      fetcher.mockImplementation(async (_a, stream) => {
        if (offline && stream === "ledger") throw new Error("offline");
        return rows.filter((e) => e.kind === stream);
      });
      journal.reconcile([account]);
      await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).sync.find((s) => s.stream === "ledger")?.error).toContain("failed"));
      expect(feeds.size).toBe(0); // No subscription until the backfill is healthy.
      offline = false;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(async () => expect((await journal.page(account, "activity", 1)).total).toBe(1));
      await vi.waitFor(() => expect(feeds.size).toBe(1));
    } finally { vi.useRealTimers(); }
  });
});
