---
slug: /mcp-tools
---

# Agent tools

Tools determine what the main conversation or a sub-agent can access.
Open its configuration under Sub-Agents and choose Edit tools.

## Available capabilities

Depending on the agent type, you can enable tools to:

- Read market prices, candles, positions, and orders.
- Research account history and save supporting material.
- Run indicators or develop custom indicators.
- Read and publish memories, record trade decisions, or update insights.
- Find sub-agents, delegate work, and inspect run results.
- Read chart layouts and edit annotations in the main conversation.
- Send notifications.
- Submit or cancel orders on the assigned Hyperliquid account.

The tool picker shows the options available to each agent. Give workers only
the tools their jobs need. Instructions alone do not prevent a worker from
using a tool you have enabled.

## Trading tools

Order tools act on real funds. Submitting an order does not mean it has filled.
Canceling orders does not close an existing position and can remove protective
stops.

Trading tools do not bypass your [risk settings](Settings.md). Keep submission
and cancellation tools disabled for workers that should only research or review.

`get_trading_capacity` includes host risk information alongside exchange capacity.
`prepare_protected_entry` returns a read-only draft with a host preflight check.
You can optionally select `preflight_orders` to check your own proposed orders
without submitting them. See [host risk and preflight](Hyperliquid.md#host-risk-and-preflight).

Enable each tool explicitly under **Sub-Agents → Edit tools** for the main
conversation or worker that needs it. The new `preflight_orders` tool does not
change existing Agent permissions. Read-only planning does not require or grant
`submit_orders` permission and does not enable trading.
