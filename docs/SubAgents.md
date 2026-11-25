---
slug: /concepts/sub-agents
---

# Sub-agents

Sub-agents are workers that handle specific jobs for an agent. Open Sub-Agents
to configure them and the main conversation.

## Configure a worker

- Start from a template or create a custom worker.
- Set its name, description, instructions, model, and supported thinking level.
- Choose the tools it can use.
- Allow or disable delegation from the main conversation.
- Reuse a persistent conversation or start fresh for each assignment.
- Set an assignment timeout.

You can save worker instructions while a job is active. New jobs use the saved
instructions; already queued or running jobs keep their original instructions.

The optional default workers are a Technical Analyst, Trader, and Daily Reviewer.
They start paused so you can review their configuration first. Updated templates
do not change installed workers or grant them new tools; edit those workers to opt in.

## Run work

- Use Run now to give a worker a task.
- Schedule work after a UTC candle close, with an optional delay.
- Configure event triggers for automatic assignments.
- Choose whether completion only saves the result, notifies the main conversation, or also wakes it to respond.
- Enable or pause workers individually.

## Background tasks

A background task is a short-lived child run of an existing worker, not another
configured sub-agent. Workers with background task tools can split independent
assignments, such as one instrument per task. Children use fresh conversations
and inherit the parent's model, instructions, insights, and tool permissions,
but cannot spawn or delegate
more work. They share the assignment deadline and the agent's live trading limits.
Instrument scope is an instruction, not a separate host-enforced trading permission.

Children publish research and trade decisions directly under the configured
worker, with their own source runs. The parent receives their results and reports
coverage without republishing their work. After starting children and completing
independent work, the parent finishes its current turn. The host waits for the
children and resumes the parent with their outcomes; no polling is needed.
Only the parent applies its configured completion policy toward the main
conversation.

`list_subagents` lists configured workers. `list_subagent_runs` and
`get_subagent_run` inspect both top-level assignments and background child runs.
Automatic outcome reports can contain shortened previews; full results remain
available through run inspection.

Open a parent run to inspect its background tasks. Stop one child independently,
or stop the parent to stop the group. Stopping does not cancel exchange orders,
close positions, or reverse an operation already sent.

## Review and manage work

- Browse run history and open a run's assignment, result, and recorded activity.
- Inspect saved publications and supporting evidence.
- Ask follow-up questions on a finished run's page. The discussion branches from
  that run's recorded conversation, without changing its result or later assignments.
  Follow-ups cannot use tools, place trades, or change settings.
- Stop a run.
- Check Notifications for expired assignments and work waiting on paused workers.
- Archive a worker while preserving its history.
- Unarchive a worker when needed. It returns paused.

Pausing or stopping work does not close positions or cancel exchange orders.
All workers share their parent agent's [trading limits](Settings.md).
