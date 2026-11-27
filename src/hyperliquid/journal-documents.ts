import { copyDocumentValue } from "../db/document-value.js";
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";

export type JournalAccount = { revision: number; projected_revision: number; history_limited: number; days: number[] };
export type JournalSync = { stream: string; cursor: number; updated_at: number | null; error: string | null };
export type JournalEntry = { id: string; kind: string; time: number; data: string; balance: string | null; active: boolean; noteCount: number };
type IndexEntry = { id: string; time: number; kind: string; active: boolean; symbol: string | null; chartFill: boolean };
const accounts = defineDocFamily({ kind: "hv.journal.account", version: 1, scope: "session", family: true, initial: () => ({ revision: 0, projected_revision: -1, history_limited: 0, days: [] as number[] }), checkpointWhen: () => true });
const syncs = defineDocFamily({ kind: "hv.journal.sync", version: 1, scope: "session", family: true, initial: (stream: string) => ({ stream, cursor: 0, updated_at: null as number | null, error: null as string | null }), checkpointWhen: () => true });
const entries = defineDocFamily({ kind: "hv.journal.entry", version: 1, scope: "session", family: true, initial: () => ({ value: null as JournalEntry | null }), checkpointWhen: () => true });
const indexes = defineDocFamily({ kind: "hv.journal.day", version: 1, scope: "session", family: true, initial: () => ({ rows: [] as IndexEntry[] }), checkpointWhen: () => true });
const notes = defineDocFamily({ kind: "hv.journal.notes", version: 1, scope: "session", family: true, initial: () => ({ rows: [] as { id: string; body: string; authorId: string; createdAt: number }[] }), checkpointWhen: () => true });
const key = (...parts: (string | number)[]) => JSON.stringify(parts);
export const journalAccount = (tx: Tx, account: string) => tx.doc(accounts, account, null);
export const journalSync = (tx: Tx, account: string, stream: string) => tx.doc(syncs, key(account, stream), stream);
export const journalSyncs = (tx: Tx, account: string) => Promise.all(["fill", "funding", "ledger"].map((stream) => journalSync(tx, account, stream)));
export const journalEntry = (tx: Tx, account: string, id: string) => tx.doc(entries, key(account, id), null);
export const journalNotes = (tx: Tx, account: string, id: string) => tx.doc(notes, key(account, id), null);
const pending = new WeakMap<Tx, Map<string, { rows: IndexEntry[]; dirty: boolean }>>();
async function bucketFor(tx: Tx, account: string, day: number) {
  let cache = pending.get(tx); if (!cache) { cache = new Map(); pending.set(tx, cache); }
  const id = key(account, day);
  let value = cache.get(id);
  if (!value) { value = { rows: copyDocumentValue((await tx.doc(indexes, id, null)).rows), dirty: false }; cache.set(id, value); }
  return value;
}
export async function flushJournalIndexes(tx: Tx) {
  for (const [id, value] of pending.get(tx) ?? []) if (value.dirty) { value.rows.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)); (await tx.doc(indexes, id, null)).rows = value.rows; }
  pending.delete(tx);
}
const dayOf = (time: number) => Math.floor(time / 86_400_000);
export async function putJournalEntry(tx: Tx, account: string, row: JournalEntry) {
  const doc = await journalEntry(tx, account, row.id);
  const old = doc.value;
  if (old && dayOf(old.time) !== dayOf(row.time)) {
    const bucket = await bucketFor(tx, account, dayOf(old.time));
    bucket.rows = bucket.rows.filter((entry) => entry.id !== row.id); bucket.dirty = true;
  }
  const state = await journalAccount(tx, account);
  const day = dayOf(row.time);
  if (!state.days.includes(day)) { state.days.push(day); state.days.sort((a, b) => a - b); }
  const bucket = await bucketFor(tx, account, day);
  const position = bucket.rows.findIndex((entry) => entry.id === row.id);
  const event = JSON.parse(row.data) as { symbol?: string; fill?: { side?: string } | null };
  const index = { id: row.id, time: row.time, kind: row.kind, active: row.active, symbol: event.symbol ?? null, chartFill: !!event.fill?.side && ["B", "A", "buy", "sell"].includes(event.fill.side) };
  if (position < 0) bucket.rows.push(index); else bucket.rows[position] = index;
  bucket.dirty = true;
  doc.value = row;
}
/** Read account-scoped day indexes; hydrate only the selected records. */
export async function journalRows(tx: Tx, account: string, filter: (row: IndexEntry) => boolean, options: { descending?: boolean; offset?: number; limit?: number } = {}) {
  const state = await journalAccount(tx, account);
  const days = options.descending ? [...state.days].reverse() : [...state.days];
  let offset = options.offset ?? 0;
  const selected: IndexEntry[] = [];
  let total = 0;
  for (const day of days) {
    const bucket = await bucketFor(tx, account, day);
    if (bucket.dirty) bucket.rows.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const rows = (options.descending ? [...bucket.rows].reverse() : bucket.rows).filter(filter);
    total += rows.length;
    const skip = Math.min(offset, rows.length);
    offset -= skip;
    const remaining = (options.limit ?? Infinity) - selected.length;
    if (remaining > 0) selected.push(...rows.slice(skip, skip + remaining));
  }
  const rows = await Promise.all(selected.map(async (entry) => (await journalEntry(tx, account, entry.id)).value!));
  return { total, rows };
}
