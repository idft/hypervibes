---
slug: /operation/hyperliquid
---

# Hyperliquid

Open Account to manage the wallet approvals HyperVibes needs for trading.
Sign in with the wallet that owns your Hyperliquid account.

## Activate your account

If the page asks you to enable trading, open Hyperliquid with the same wallet.
Complete its activation and deposit steps, then return and refresh Account.

## Trading API key

- Generate a trading API key and approve it with your browser wallet.
- Import an existing Hyperliquid trading API key if you already have one.
- Check its approval and expiry status.
- Re-generate it when you need a replacement.

The import field is for the trading API key's private key, never your main
wallet's private key or seed phrase. Protect this key because it authorizes
trading on your account.

## Builder fee

- Review the builder fee shown in the app before approving it.
- Approve or change it with your wallet.
- Cancel the approval from Account if needed.

The builder fee applies to eligible HyperVibes orders in addition to exchange
fees. An approval is not a deposit or a subscription payment.

## Trading accounts

- View your main account and sub-accounts with their balances.
- Check which app agent uses each account.
- Assign an unused account when creating an agent.
- Create a sub-account during agent setup if Hyperliquid permits it.

Each account can belong to only one app agent at a time. Use Hyperliquid to
manage deposits and transfers. The agent order tools trade main-DEX perpetuals;
they do not provide general spot trading or fund transfers.

## Account and capacity tools

`get_account` reads balances, holds, positions, open orders, and current TWAP
schedules across discovered perpetual DEXs and spot. TWAPs can create future
exposure even when there are no open orders. Check coverage and freshness:
missing data does not mean no commitments, and complete coverage is not trading
approval. Equity is reported as unknown when the account-mode accounting cannot
be verified.

Select `get_trading_capacity` in a worker's tools to let it check exchange capacity
for a specific main-DEX perpetual. Buy/sell capacity is not a maximum new-position
size, a recommendation, or an acceptance guarantee. Unknown values must not be
used for sizing. Risk limits still apply.

## Host risk and preflight

`get_trading_capacity.hostRisk` reports this Agent's host limits separately from
venue capacity. A configured numeric cap is an exact USDC decimal string;
`unlimited` means no configured cap, while `unknown` means unavailable evidence,
not zero or unlimited. Keep money as exact decimal strings, not rounded
floating-point values. The policy revision identifies the current authoritative
risk-setting content, not a worker's frozen instructions or an approval token.

`prepare_protected_entry.hostPreflight` checks the draft without placing orders.
The optional, separately selectable `preflight_orders` tool checks your own
proposed orders. Neither tool reserves capacity, enables trading, changes
permissions, or guarantees acceptance or a fill. See [tool selection](MCPTools.md).

Host checks retain conservative gross-exposure accounting: positions plus
non-reduce-only open orders and local pending or uncertain entries. Entry
notional uses the higher of the current midpoint and the prepared price. Matching
local and venue orders are deduplicated; recent fills can briefly count twice
while snapshots catch up. Opposing entries do not create netting credit.
Reduce-only orders do not consume opening-exposure capacity. This is not venue
margin capacity, a recommended size, or enforcement of strategy, sizing advice,
or TP/SL policy.

The preflight tool transcript records the exact normalized orders, their
fingerprint, and the policy revision used for the check. `submit_orders` still
validates current settings before sending; actual submissions record authoritative
validation in the existing order events. Replay keeps the recorded outcome,
not a newly calculated approval. Check current evidence before a new submission.

## Stopping activity and closing positions

[Emergency stop](Agents.md#emergency-stop-and-re-enable) disables the app agent
and aborts its runs without changing exchange orders or positions. Existing
orders can still fill while the agent is disabled.

For a manual exit, use **Close at market** beside the position on the
[Dashboard](Dashboard.md#close-a-position). This cancels that market's orders and
attempts a reduce-only close, even while the agent is disabled. Verify the
result: guarded market orders may only partially fill, and network failures can
leave outcomes unknown.

App [risk settings](Settings.md) do not restrict trades you place directly on
Hyperliquid or through other apps.
