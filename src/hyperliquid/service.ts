import { copyDocumentValue } from "../db/document-value.js";
import { SharedHyperliquidFeeds } from "./shared-feeds.js";
import { MarketCharts } from "./market-charts.js";
import { loadMarketSnapshot } from "./market-snapshot.js";
import type { TradingAuthority } from "./orders/order-service.js";
import { readAuthRecords } from "../db/auth-schema.js";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { loadAccountStatus } from "./account-status.js";
import { loadTradingCapacity, type TradingCapacity } from "./trading-capacity.js";
import { RiskSettingsService } from "./orders/risk-settings.js";
import type { JournalService } from "./journal-service.js";
import type { ChartFillRange } from "../charts/trading-contracts.js";
import { loadAgentDashboard, type AgentDashboard } from "./agent-dashboard.js";
import { LiveDashboards, type AccountFeedFactory } from "./live-dashboard.js";
import { agentId } from "../agents/agent-input.js";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { privateKeyToAccount } from "viem/accounts";
import type { EncryptionKeySetting } from "../config.js";
import type { ApplicationDatabase } from "../db/shared-database.js";
import type { FastifyBaseLogger } from "fastify";
import { getAgent, listAgents } from "../db/agent-schema.js";
import { type HyperliquidSettingsRow } from "../db/exchange-schema.js";
import {
  accountModeError,
  loadOwnedTradingAccounts,
  maxBuilderFee,
  type AccountMode,
  type OwnedTradingAccounts,
} from "./account-info.js";
import { addDecimals } from "./decimal.js";
import {
  agentSubaccountName,
  API_WALLET_APPROVAL_MS,
  BUILDER_FEE_BPS_TO_TENTHS,
  BUILDER_RECIPIENT,
  DEFAULT_BUILDER_FEE_BPS,
  MAX_BUILDER_FEE_BPS,
  MAX_BUILDER_FEE_TENTHS_OF_BP,
  MIN_BUILDER_FEE_BPS,
  REVOKED_BUILDER_FEE_RATE,
} from "./constants.js";
import { decryptSecret, encryptSecret, generateWalletPrivateKey, type EncryptionKey } from "./crypto.js";
import { exchangeErrorMessage, exchangeSuccess, relaySignedAction, SubaccountCreator } from "./exchange.js";
import { HyperliquidError } from "./errors.js";
import {
  parseSignedAction,
  signatureMatches,
  validApproveAgentAction,
  validApproveBuilderFeeAction,
  type SignedAction,
} from "./signing.js";

export const HyperliquidSettingsDocument = defineDocFamily<{ value: HyperliquidSettingsRow | null }, null>({
  kind: "hyperliquid-settings", version: 1, scope: "session", family: true,
  initial: () => ({ value: null }), checkpointWhen: () => true,
});

export interface AuthenticatedWallet {
  id: string;
  walletAddress: string;
}

export interface ApiWalletView {
  address: string | null;
  state: "not-setup" | "approval-required" | "approved" | "expired-or-unavailable";
  expiresAt: number | null;
  showExpired: boolean;
}

export interface BuilderFeeView {
  feeBps: number;
  approved: boolean;
}

export interface AccountRowView {
  name: string;
  address: string;
  agentId: string | null;
  agentName: string | null;
  /** Plain decimal USDC balance string, or null when unavailable. */
  balance: string | null;
}

export interface AccountView {
  walletAddress: string;
  accountMode: AccountMode;
  accountModeMessage: string | null;
  encryptionConfigured: boolean;
  apiWallet: ApiWalletView | null;
  builderFee: BuilderFeeView;
  accounts: AccountRowView[];
  /** Plain decimal total across accounts, or null when incomplete. */
  totalBalance: string | null;
  lookupError: string | null;
}

export interface SubaccountChoice {
  name: string | null;
  address: string;
  /** Plain decimal USDC balance string, or null when unavailable. */
  balance: string | null;
  assignedTo: { agentId: string; agentName: string } | null;
}

export interface TradingAccountChoices {
  mainAddress: string;
  mainBalance: string | null;
  mainAssignedTo: string | null;
  subaccounts: SubaccountChoice[];
  subaccountCapacity: string | null;
  lookupError: string | null;
  accountModeSupported: boolean;
  apiWalletReady: boolean;
}

/** Owns every user's Hyperliquid settings and the shared exchange clients. */
export class HyperliquidService {
  private readonly creator: SubaccountCreator;
  private readonly live: LiveDashboards;
  private readonly feeds: SharedHyperliquidFeeds;
  readonly charts: MarketCharts;
  private started = false;
  private stopped = false;
  private reconcileChain: Promise<void> = Promise.resolve();
  private reconcileTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly db: ApplicationDatabase,
    private readonly encryptionKey: EncryptionKeySetting | undefined,
    private readonly transport: HttpTransport = new HttpTransport(),
    feedFactory?: AccountFeedFactory,
    private readonly journal?: JournalService,
    nonceManager?: (signer: string) => Promise<number>,
    private readonly log?: FastifyBaseLogger,
    feeds: SharedHyperliquidFeeds = new SharedHyperliquidFeeds(),
  ) {
    this.feeds = feeds;
    this.creator = new SubaccountCreator(transport, nonceManager);
    this.live = new LiveDashboards(transport, feedFactory ?? feeds.account);
    this.charts = new MarketCharts(transport, feeds.candle);
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.log?.info("Starting Hyperliquid service");
    void this.reconcileLinkedAccounts();
  }

  /** Reconciles journal and live feeds with the linked trading accounts.
   * Called once at start and on every account-linking event; failures retry. */
  reconcileLinkedAccounts(strict = false): Promise<void> {
    const reconciliation = this.reconcileChain.then(async () => {
      if (this.stopped) return;
      try {
        const rows = await this.db.documents(async (tx) => (await listAgents(tx))
          .filter((agent) => agent.tradingAccountAddress && agent.state !== "stopping" && agent.state !== "stopped")
          .map((agent) => ({ address: agent.tradingAccountAddress })));
        if (this.stopped) return;
        const addresses = rows.flatMap((row) => row.address ? [row.address] : []);
        await this.journal?.reconcile(addresses);
        await this.live.reconcile(addresses);
        this.log?.debug({ accounts: addresses.length }, "Reconciled linked Hyperliquid accounts");
      } catch (error: unknown) {
        this.log?.error(error, "Unable to refresh linked Hyperliquid accounts; retrying");
        if (!this.stopped) {
          this.reconcileTimer = setTimeout(() => { void this.reconcileLinkedAccounts(); }, 30_000);
          this.reconcileTimer.unref();
        }
        if (strict) throw error;
      }
    });
    this.reconcileChain = reconciliation.catch(() => {});
    return reconciliation;
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.reconcileTimer);
    await this.reconcileChain;
    try { await Promise.all([this.live.close(), this.charts.close()]); }
    finally { await this.journal?.close(); this.feeds.close(); }
  }

  private async dashboardAccount(userId: string, id: string) {
    const agent = await this.db.documents((tx) => getAgent(tx, agentId(id)));
    if (!agent || agent.userId !== userId) throw new HyperliquidError("Agent not found", 404);
    if (agent.state === "stopping" || agent.state === "stopped") throw new HyperliquidError("Agent is being deleted", 409);
    if (!agent.tradingAccountAddress) throw new HyperliquidError("Agent is missing its required Hyperliquid account", 409);
    return agent.tradingAccountAddress;
  }

  /** Internal Agent-bound research capability; no exchange mutation or signing. */
  async catchUpJournal(id: string, end: number, signal?: AbortSignal) {
    const agent = await this.db.documents((tx) => getAgent(tx, id));
    if (!agent?.tradingAccountAddress || agent.state === "stopping" || agent.state === "stopped") throw new HyperliquidError("Agent has no trading account", 409);
    return this.journal ? this.journal.ensureThrough(agent.tradingAccountAddress, end, signal) : { attempted: false, limitation: "Journal synchronization is unavailable" };
  }

  async agentTradingAccount(userId: string, id: string) {
    if (this.stopped) throw new HyperliquidError("Hyperliquid service is closed", 503);
    return this.dashboardAccount(userId, id);
  }

  /** Signing authority is resolved by the host, never from tool arguments. */
  async orderAuthority(userId: string, id: string, signal: AbortSignal, needsBuilder: boolean): Promise<TradingAuthority> {
    const account = (await this.agentTradingAccount(userId, id))?.toLowerCase();
    if (!account) throw new HyperliquidError("Assign a trading account first.", 409);
    const wallets = await this.db.documents(async (tx) => readAuthRecords(tx, "hvWalletAddresses", { field: "userId", value: userId }));
    const primary = wallets.filter((wallet) => wallet.isPrimary);
    const wallet = primary.length === 1 ? primary[0] : wallets.length === 1 ? wallets[0] : undefined;
    if (!wallet || (typeof wallet.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(wallet.address))) throw new HyperliquidError("A unique owner wallet is required for order signing.", 409);
    const owner = wallet.address.toLowerCase() as `0x${string}`;
    const info = new InfoClient({ transport: this.transport });
    const role = await info.userRole({ user: account as `0x${string}` }, signal);
    if (!(account === owner && role.role === "user") && !(role.role === "subAccount" && role.data.master.toLowerCase() === owner)) throw new HyperliquidError("Assigned trading account ownership could not be verified.", 409);
    const row = await this.settings(userId);
    const privateKey = await this.decryptSigner(userId);
    const signer = privateKeyToAccount(privateKey as `0x${string}`);
    if (signer.address.toLowerCase() !== row?.apiWalletAddress?.toLowerCase()) throw new HyperliquidError("Stored signer identity does not match its configuration.", 409);
    const signerRole = await info.userRole({ user: signer.address }, signal);
    if (signerRole.role !== "agent" || signerRole.data.user.toLowerCase() !== owner) throw new HyperliquidError("Trading signer approval could not be verified on the exchange.", 409);
    const fee = row?.builderFeeTenthsOfBp ?? 0;
    const remoteFee = needsBuilder ? await maxBuilderFee(this.transport, owner, BUILDER_RECIPIENT, signal) : 0;
    if (needsBuilder && (!row?.builderFeeApprovedAt || !Number.isInteger(fee) || fee < 1 || fee > MAX_BUILDER_FEE_TENTHS_OF_BP || !Number.isSafeInteger(remoteFee) || remoteFee < fee)) throw new HyperliquidError("Builder fee approval is missing or insufficient.", 409);
    return { account, privateKey, ...(account === owner ? {} : { vaultAddress: account as `0x${string}` }), builder: { b: BUILDER_RECIPIENT, f: needsBuilder ? fee : 0 } };
  }

  async marketSnapshot(instrument: string, signal?: AbortSignal) {
    if (this.stopped) throw new HyperliquidError("Hyperliquid service is closed", 503);
    return loadMarketSnapshot(this.transport, instrument, signal);
  }

  async agentAccountStatus(userId: string, id: string, signal?: AbortSignal) {
    if (this.stopped) throw new HyperliquidError("Hyperliquid service is closed", 503);
    const address = await this.dashboardAccount(userId, id);
    return loadAccountStatus(this.transport, address, signal);
  }

  /** Read-only capacity for the host-resolved account; no signer or trading authority. */
  async agentTradingCapacity(userId: string, id: string, instrument: string, signal?: AbortSignal): Promise<TradingCapacity> {
    if (this.stopped) throw new HyperliquidError("Hyperliquid service is closed", 503);
    const boundId = agentId(id);
    const address = await this.dashboardAccount(userId, boundId);
    const [capacity, hostRisk] = await Promise.all([
      loadTradingCapacity(this.transport, address, instrument, signal),
      new RiskSettingsService(this.db).observe(boundId),
    ]);
    signal?.throwIfAborted();
    return { ...capacity, hostRisk };
  }

  async agentDashboard(userId: string, id: string) {
    const address = await this.dashboardAccount(userId, id);
    const [snapshot, balanceHistory] = await Promise.all([
      this.started && address ? this.live.snapshot(address) : loadAgentDashboard(this.transport, address),
      address && this.journal ? this.journal.balanceHistory(address) : null,
    ]);
    return { ...snapshot, balanceHistory };
  }

  async watchDashboard(userId: string, id: string, signal: AbortSignal, publish: (snapshot: AgentDashboard) => void) {
    const address = await this.dashboardAccount(userId, id);
    if (signal.aborted || this.stopped) return;
    if (!this.started || !address) {
      const snapshot = await loadAgentDashboard(this.transport, null);
      if (!signal.aborted && !this.stopped) publish(snapshot);
      return;
    }
    let balanceHistory: AgentDashboard["balanceHistory"] = null;
    let latest = this.live.snapshot(address);
    let active = true;
    let initialized = false;
    let ready: () => void = () => {};
    const initial = new Promise<void>((resolve) => { ready = resolve; });
    const unsubscribe = this.journal?.watchBalanceHistory(address, (history) => {
      balanceHistory = history;
      ready();
      if (initialized && active && !signal.aborted && !this.stopped) publish({ ...latest, balanceHistory });
    });
    // Also settle initialization if journal shutdown suppresses the first callback.
    if (unsubscribe) void unsubscribe.ready.then(ready, ready);
    else ready();
    // Detach immediately on abort, rather than waiting for the live feed to settle.
    const detach = () => { active = false; ready(); void unsubscribe?.(); };
    signal.addEventListener("abort", detach, { once: true });
    try {
      await initial;
      if (!active || signal.aborted || this.stopped) return;
      initialized = true;
      await this.live.watch(address, signal, (snapshot) => {
        latest = snapshot;
        if (active && !signal.aborted && !this.stopped) publish({ ...latest, balanceHistory });
      });
    } finally {
      active = false;
      signal.removeEventListener("abort", detach);
      await unsubscribe?.();
    }
  }

  async agentJournal(userId: string, id: string, view: "trades" | "activity", page: number) {
    const address = await this.dashboardAccount(userId, id);
    if (!this.journal) throw new HyperliquidError("Journal is unavailable", 503);
    return this.journal.page(address, view, page);
  }

  async chartFills(userId: string, id: string, coin: string, range: ChartFillRange) {
    const address = await this.dashboardAccount(userId, id);
    if (!this.journal) throw new HyperliquidError("Journal is unavailable", 503);
    return this.journal.chartFills(address, coin, range);
  }

  async journalNotes(userId: string, id: string, target: string) {
    const address = await this.dashboardAccount(userId, id);
    if (!address || !this.journal) throw new HyperliquidError("Journal entry not found", 404);
    return this.journal.notes(address, target);
  }

  async addJournalNote(userId: string, id: string, target: string, body: string) {
    const address = await this.dashboardAccount(userId, id);
    if (!address || !this.journal) throw new HyperliquidError("Journal entry not found", 404);
    await this.journal.addNote(address, target, userId, body);
  }

  async settings(userId: string): Promise<HyperliquidSettingsRow | undefined> {
    return this.db.documents(async (tx) => copyDocumentValue((await tx.doc(HyperliquidSettingsDocument, userId, null)).value) ?? undefined);
  }

  private async ensureSettings(userId: string): Promise<HyperliquidSettingsRow> {
    return this.db.documents(async (tx) => {
      const doc = await tx.doc(HyperliquidSettingsDocument, userId, null);
      const now = Date.now();
      doc.value ??= { userId, apiWalletAddress: null, privateKeyCiphertext: null, privateKeyKeyId: null,
        apiWalletApprovedAt: null, apiWalletExpiresAt: null, apiWalletExpiryCheckedAt: null,
        builderFeeTenthsOfBp: 0, builderFeeApprovedAt: null, createdAt: now, updatedAt: now };
      return copyDocumentValue(doc.value);
    });
  }

  private async updateSettings(userId: string, patch: Partial<HyperliquidSettingsRow>, predicate: (row: HyperliquidSettingsRow) => boolean = () => true) {
    await this.db.documents(async (tx) => {
      const doc = await tx.doc(HyperliquidSettingsDocument, userId, null);
      if (doc.value && predicate(doc.value)) Object.assign(doc.value, patch);
    });
  }

  /** True when the trading signer exists, is approved and not known-expired. */
  apiWalletIsReady(row: HyperliquidSettingsRow | undefined): boolean {
    if (!row?.apiWalletAddress || !row.privateKeyCiphertext || !row.privateKeyKeyId || !row.apiWalletApprovedAt) return false;
    const now = Date.now();
    if (row.apiWalletExpiresAt && row.apiWalletExpiresAt <= now) return false;
    if (row.apiWalletExpiresAt && !row.apiWalletExpiryCheckedAt) return false;
    return true;
  }

  private apiWalletView(row: HyperliquidSettingsRow | undefined): ApiWalletView | null {
    if (!row?.apiWalletAddress) return null;
    const expired = row.apiWalletExpiresAt !== null && row.apiWalletExpiresAt <= Date.now();
    const state: ApiWalletView["state"] = !row.apiWalletApprovedAt
      ? "approval-required"
      : expired || !this.apiWalletIsReady(row) ? "expired-or-unavailable" : "approved";
    return {
      address: row.apiWalletAddress,
      state,
      expiresAt: row.apiWalletExpiresAt,
      showExpired: Boolean(row.apiWalletApprovedAt) && expired,
    };
  }

  /** Generates or imports a trading signer and stores it encrypted. */
  async storeApiWallet(userId: string, source: "generate" | "import", importedKey: string): Promise<string> {
    if (!this.encryptionKey) throw new HyperliquidError("Trading signer storage is not configured on the server", 503);
    let privateKey: string;
    if (source === "generate") privateKey = generateWalletPrivateKey();
    else if (source === "import" && importedKey.trim()) privateKey = importedKey.trim();
    else if (source === "import") throw new HyperliquidError("Private key is required.");
    else throw new HyperliquidError("Select an API wallet option.");
    let address: string;
    try { address = privateKeyToAccount(privateKey as `0x${string}`).address.toLowerCase(); }
    catch { throw new HyperliquidError("Private key is invalid."); }
    const row = await this.ensureSettings(userId);
    if (row.apiWalletAddress === address) throw new HyperliquidError("Use a fresh trading signer address.");
    const ciphertext = encryptSecret(this.encryptionKey as EncryptionKey, privateKey);
    await this.updateSettings(userId, {
      apiWalletAddress: address,
      privateKeyCiphertext: Buffer.from(ciphertext).toString("base64"),
      privateKeyKeyId: this.encryptionKey.id,
      apiWalletApprovedAt: null,
      apiWalletExpiresAt: null,
      apiWalletExpiryCheckedAt: null,
      updatedAt: Date.now(),
    });
    return address;
  }

  /** Relays a main-wallet-signed ApproveAgent action and records the approval. */
  async approveApiWallet(user: AuthenticatedWallet, request: unknown): Promise<void> {
    const signed = parseSignedAction(request);
    const row = await this.settings(user.id);
    if (!row?.apiWalletAddress) throw new HyperliquidError("Set up a trading signer first.");
    if (!validApproveAgentAction(signed.action, row.apiWalletAddress)
      || !(await signatureMatches(signed.action, signed.signature, user.walletAddress, "approveAgent"))) {
      throw new HyperliquidError("Invalid trading signer approval.");
    }
    const exchange = await this.relay(signed);
    if (!exchangeSuccess(exchange)) {
      throw new HyperliquidError(exchangeErrorMessage(exchange), 502);
    }
    const now = Date.now();
    await this.updateSettings(user.id, {
      apiWalletApprovedAt: now,
      apiWalletExpiresAt: now + API_WALLET_APPROVAL_MS,
      apiWalletExpiryCheckedAt: now,
      updatedAt: now,
    }, (row) => Boolean(row.apiWalletAddress && row.privateKeyCiphertext && row.privateKeyKeyId));
    const approved = await this.settings(user.id);
    if (!approved?.apiWalletApprovedAt) throw new HyperliquidError("Trading signer approval conflict", 409);
  }

  /** Relays a main-wallet-signed ApproveBuilderFee action and stores the fee. */
  async approveBuilderFee(user: AuthenticatedWallet, request: unknown, feeBps: number): Promise<void> {
    const maxFeeRate = `${(feeBps / 100).toFixed(2)}%`;
    if (!Number.isSafeInteger(feeBps) || feeBps < MIN_BUILDER_FEE_BPS || feeBps > MAX_BUILDER_FEE_BPS) {
      throw new HyperliquidError("Builder fee must be between 1 and 10 basis points.");
    }
    await this.relayBuilderFee(user, request, maxFeeRate);
    await this.ensureSettings(user.id);
    await this.updateSettings(user.id, {
      builderFeeTenthsOfBp: feeBps * BUILDER_FEE_BPS_TO_TENTHS,
      builderFeeApprovedAt: Date.now(),
      updatedAt: Date.now(),
    });
  }

  /** Relays a main-wallet-signed builder-fee revocation. */
  async cancelBuilderFee(user: AuthenticatedWallet, request: unknown): Promise<void> {
    await this.relayBuilderFee(user, request, REVOKED_BUILDER_FEE_RATE);
    await this.updateSettings(user.id, { builderFeeApprovedAt: null, updatedAt: Date.now() });
  }

  private async relayBuilderFee(user: AuthenticatedWallet, request: unknown, maxFeeRate: string): Promise<void> {
    const signed = parseSignedAction(request);
    if (!validApproveBuilderFeeAction(signed.action, maxFeeRate)
      || !(await signatureMatches(signed.action, signed.signature, user.walletAddress, "approveBuilderFee"))) {
      throw new HyperliquidError("Invalid builder fee approval.");
    }
    const exchange = await this.relay(signed);
    if (!exchangeSuccess(exchange)) {
      throw new HyperliquidError(exchangeErrorMessage(exchange), 502);
    }
  }

  private async relay(signed: SignedAction): Promise<unknown> {
    try {
      return await relaySignedAction(this.transport, signed.action, signed.signature);
    } catch {
      throw new HyperliquidError("Hyperliquid exchange unavailable", 502);
    }
  }

  /** Reconciles the stored builder fee with Hyperliquid's current maximum. */
  private async reconcileBuilderFee(user: AuthenticatedWallet): Promise<BuilderFeeView> {
    const row = await this.settings(user.id);
    const saved = row?.builderFeeTenthsOfBp ?? 0;
    try {
      const remote = await maxBuilderFee(this.transport, user.walletAddress, BUILDER_RECIPIENT);
      const capped = Math.min(remote, MAX_BUILDER_FEE_TENTHS_OF_BP);
      const tenths = capped > 0 && capped !== saved ? capped : saved;
      // Coverage must be judged against the value synced from Hyperliquid,
      // never against a stale pre-sync value: a first visit by a user who
      // already approved the fee on Hyperliquid must show as approved.
      const covered = tenths > 0 && remote >= tenths;
      if (tenths !== saved) {
        await this.ensureSettings(user.id);
        await this.updateSettings(user.id, { builderFeeTenthsOfBp: tenths, updatedAt: Date.now() });
      }
      if (covered && !row?.builderFeeApprovedAt) {
        await this.ensureSettings(user.id);
        await this.updateSettings(user.id, { builderFeeApprovedAt: Date.now(), updatedAt: Date.now() }, (row) => row.builderFeeApprovedAt === null);
      } else if (!covered && row?.builderFeeApprovedAt) {
        await this.updateSettings(user.id, { builderFeeApprovedAt: null, updatedAt: Date.now() }, (row) => row.builderFeeApprovedAt !== null);
      }
      const feeBps = tenths > 0 && tenths % BUILDER_FEE_BPS_TO_TENTHS === 0
        ? Math.min(Math.max(tenths / BUILDER_FEE_BPS_TO_TENTHS, MIN_BUILDER_FEE_BPS), MAX_BUILDER_FEE_BPS)
        : DEFAULT_BUILDER_FEE_BPS;
      return { feeBps, approved: covered };
    } catch {
      // Keep the last known approval when the lookup fails.
      return { feeBps: this.displayFeeBps(saved), approved: Boolean(row?.builderFeeApprovedAt) };
    }
  }

  private displayFeeBps(tenths: number): number {
    return tenths > 0 && tenths % BUILDER_FEE_BPS_TO_TENTHS === 0
      ? Math.min(Math.max(tenths / BUILDER_FEE_BPS_TO_TENTHS, MIN_BUILDER_FEE_BPS), MAX_BUILDER_FEE_BPS)
      : DEFAULT_BUILDER_FEE_BPS;
  }

  /** Assembles the full Account page view for a signed-in wallet. */
  async accountView(user: AuthenticatedWallet): Promise<AccountView> {
    const [row, accounts, builderFee] = await Promise.all([
      this.settings(user.id),
      loadOwnedTradingAccounts(this.transport, user.walletAddress, { includeCapacity: false }),
      this.reconcileBuilderFee(user),
    ]);
    const assignments = await this.db.documents(async (tx) => (await listAgents(tx))
      .filter((agent) => agent.tradingAccountAddress !== null)
      .map((agent) => ({ address: agent.tradingAccountAddress, agentId: agent.id, agentName: agent.name })));
    const assignmentFor = (address: string) => assignments
      .find((assignment) => assignment.address?.toLowerCase() === address.toLowerCase());

    const rows: AccountRowView[] = [this.accountRow("Main Account", accounts.mainAddress, accounts.mainBalance, assignmentFor)];
    for (const subaccount of accounts.subaccounts) {
      rows.push(this.accountRow(subaccount.name ?? "Unnamed subaccount", subaccount.address, subaccount.balance, assignmentFor));
    }
    const total = rows.length > 1 ? this.totalBalance(accounts) : null;
    return {
      walletAddress: user.walletAddress,
      accountMode: accounts.accountMode,
      accountModeMessage: accountModeError(accounts.accountMode),
      encryptionConfigured: Boolean(this.encryptionKey),
      apiWallet: this.apiWalletView(row),
      builderFee,
      accounts: rows,
      totalBalance: total,
      lookupError: accounts.lookupError,
    };
  }

  private accountRow(name: string, address: string, balance: string | null,
    assignmentFor: (address: string) => { agentId: string; agentName: string } | undefined): AccountRowView {
    const assignment = assignmentFor(address);
    return {
      name,
      address,
      agentId: assignment?.agentId ?? null,
      agentName: assignment?.agentName ?? null,
      balance,
    };
  }

  private totalBalance(accounts: OwnedTradingAccounts): string | null {
    let total: string | null = "0";
    for (const balance of [accounts.mainBalance, ...accounts.subaccounts.map((subaccount) => subaccount.balance)]) {
      if (!balance) return null;
      total = addDecimals(total, balance);
      if (!total) return null;
    }
    return total;
  }

  /** Account choices for the Create Agent page. */
  async tradingAccountChoices(user: AuthenticatedWallet): Promise<TradingAccountChoices> {
    const [row, accounts] = await Promise.all([
      this.settings(user.id),
      loadOwnedTradingAccounts(this.transport, user.walletAddress, { includeCapacity: true }),
    ]);
    const assignments = await this.db.documents(async (tx) => (await listAgents(tx))
      .filter((agent) => agent.tradingAccountAddress !== null)
      .map((agent) => ({ address: agent.tradingAccountAddress, agentId: agent.id, agentName: agent.name })));
    const assignmentFor = (address: string) => assignments
      .find((assignment) => assignment.address?.toLowerCase() === address.toLowerCase());
    const mainAssignment = assignmentFor(accounts.mainAddress);
    return {
      mainAddress: accounts.mainAddress,
      mainBalance: accounts.mainBalance,
      mainAssignedTo: mainAssignment?.agentName ?? null,
      subaccounts: accounts.subaccounts.map((subaccount) => ({
        name: subaccount.name,
        address: subaccount.address,
        balance: subaccount.balance,
        assignedTo: assignmentFor(subaccount.address) ?? null,
      })),
      subaccountCapacity: accounts.subaccountCapacity,
      lookupError: accounts.lookupError ?? accountModeError(accounts.accountMode),
      accountModeSupported: accounts.accountMode === "unified",
      apiWalletReady: this.apiWalletIsReady(row),
    };
  }

  /** Creates a Hyperliquid sub-account for an agent using the trading signer. */
  async createAgentSubaccount(user: AuthenticatedWallet, displayName: string): Promise<{ address: string; created: boolean }> {
    const name = agentSubaccountName(displayName);
    if (!name || name === "vt-") throw new HyperliquidError("Enter an agent name first.");
    const privateKey = await this.decryptSigner(user.id);
    const result = await this.creator.create(user.walletAddress.toLowerCase(), name, privateKey);
    if (!result.ok) {
      throw new HyperliquidError(
        result.failure.kind === "rejected" ? result.failure.message
          : result.failure.kind === "lookup-unavailable" ? "Hyperliquid account data is temporarily unavailable."
            : "Sub-Account creation could not be confirmed. Refresh the account list before retrying.",
        result.failure.kind === "rejected" ? 422 : 502,
      );
    }
    return result.subaccount;
  }

  /** Loads the decrypted trading signer for exchange signing only. */
  async decryptSigner(userId: string): Promise<string> {
    if (!this.encryptionKey) throw new HyperliquidError("Trading signer storage is not configured on the server", 503);
    const row = await this.settings(userId);
    if (!row || !this.apiWalletIsReady(row)) throw new HyperliquidError("Set up and approve a trading signer first.", 409);
    if (!row.privateKeyCiphertext) throw new HyperliquidError("The stored trading signer is incomplete.", 409);
    if (row.privateKeyKeyId !== this.encryptionKey.id) {
      throw new HyperliquidError("The stored trading signer uses an unknown encryption key.", 409);
    }
    try {
      return decryptSecret(this.encryptionKey as EncryptionKey, Buffer.from(row.privateKeyCiphertext, "base64"));
    } catch {
      throw new HyperliquidError("The stored trading signer could not be decrypted.", 409);
    }
  }
}