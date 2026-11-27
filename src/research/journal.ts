import { copyDocumentValue } from "../db/document-value.js";
import { getAgent } from "../db/agent-schema.js";
import { journalRows, journalAccount, journalSyncs } from "../hyperliquid/journal-documents.js";
import type { SharedDatabase } from "../db/shared-database.js";
import type { JournalTrade } from "../hyperliquid/journal-model.js";
import { amount } from "../hyperliquid/journal-decimal.js";
import { AgentError } from "../agents/agent-input.js";

/** Reads only application journal tables; no private harness storage. */
export async function researchJournal(db: SharedDatabase, agentId: string, start: number, end: number, limit: number, before?: { time: number; id: string }) {
  if (![start, end, limit].every(Number.isSafeInteger) || start < 0 || end <= start || limit < 1 || limit > 1000 || (before && (!Number.isSafeInteger(before.time) || before.id.length > 128))) throw new AgentError("Invalid journal bounds");
  return db.documents(async (tx) => {
    const agent = await getAgent(tx,agentId);
    if (!agent?.tradingAccountAddress) throw new AgentError("Agent has no trading account");
    const account = agent.tradingAccountAddress.toLowerCase();
    const {rows} = await journalRows(tx,account,row => row.kind === "trade" && row.active && row.time >= start && row.time < end && (row.time < (before?.time ?? end) || row.time === before?.time && row.id < before.id),{descending: true,limit: limit+1});
    const sync = await journalSyncs(tx,account), state = await journalAccount(tx,account);
    const complete = Boolean(state && !state.history_limited && state.revision === state.projected_revision && sync.length === 3 && sync.every((row) => row.updated_at && !row.error && row.cursor >= end));
    const trades = rows.slice(0, limit).map((row) => {
      const {parts: _parts,...trade} = JSON.parse(row.data) as JournalTrade;
      void _parts;
      return { ...trade, funding: complete ? trade.funding : null, net: complete ? trade.net : null };
    });
    const closed = trades.filter((trade) => trade.status === "closed");
    const knownNet = closed.filter((trade) => trade.net !== null);
    const sum = (values: string[]) => values.reduce((total, value) => total.add(amount(value)), amount("0")).toString();
    const tail = rows[Math.min(limit, rows.length) - 1];
    return { trades, next: rows.length > limit && tail ? { time: tail.time, id: tail.id } : null,
      performance: { scope: "returned closed trades only; not account equity/returns", closed: closed.length, knownNetCount: knownNet.length,
        knownNetSum: sum(knownNet.map((trade) => trade.net!)), knownNetWins: knownNet.filter((trade) => amount(trade.net!).sign > 0).length,
        grossPnl: sum(closed.map((trade) => trade.grossPnl)), fees: sum(closed.map((trade) => trade.fees)) },
      coverage: { complete, historyLimited: state?.history_limited === 1, sync: copyDocumentValue(sync), filter: "lastActivityAt in [start,end); persistent trade projections may change during sync", truncated: rows.length > limit } };
  });
}
