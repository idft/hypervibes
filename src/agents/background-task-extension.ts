import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { StartBackgroundTaskSchema, StopBackgroundTaskSchema, type BackgroundTaskOperations } from "./background-task-contracts.js";
import type { ExecutionContextService } from "./execution-context.js";

export function createBackgroundTaskExtension(service: BackgroundTaskOperations, agentId: string, execution: ExecutionContextService) {
  return defineExtension({
    name: "background-tasks",
    tools: [
      defineTool({
        name: "start_background_task",
        description: "Start one independent background assignment as a child run of your configured worker, not a new configured sub-agent. Supply a short label, a self-contained task, and optionally an instrument. Returns a durable admission receipt with a child run ID; execution may be queued. Do not repeat an accepted assignment. Children inherit frozen instructions, insights and tool permissions, cannot spawn or delegate, and publish their own research/decisions. They share the parent's deadline and live account risk limits. At most 32 children per assignment, including finished children. Not available to root chat or child tasks. After starting children and completing independent work, finish your current turn. The host waits for the children and resumes you with their outcomes. Then summarize the group. Do not poll.",
        parameters: StartBackgroundTaskSchema,
        replay: "safe",
        execute: async (args, api, context) => {
          const { actor } = await execution.resolve(agentId, api, context);
          const run = await service.start(agentId, args, { actor }, context.abortSignal);
          await api.details({ runId: run.id }, context);
          return { output: [{ type: "text" as const, text: JSON.stringify({ runId: run.id, parentRunId: run.parentRunId, label: run.childLabel, status: run.status, deadlineAt: run.deadlineAt }) }] };
        },
      }),
      defineTool({
        name: "stop_background_task",
        description: "Stop one of your own direct background tasks. Does not stop siblings, cancel existing exchange orders, or reverse an operation already sent. A finished child's stop is safe to repeat. Use get_subagent_run for read-only evidence.",
        parameters: StopBackgroundTaskSchema,
        replay: "safe",
        execute: async (args, api, context) => {
          const { actor } = await execution.resolve(agentId, api, context);
          const run = await service.stopChild(agentId, args.run_id, actor, context.abortSignal);
          await api.details({ runId: run.id }, context);
          return { output: [{ type: "text" as const, text: JSON.stringify({ runId: run.id, status: run.status }) }] };
        },
      }),
    ],
    sections: [section("background-tasks", ({ agent }) => {
      const tools = new Set([...agent.tools, ...agent.callable, ...agent.deferred].map((tool) => tool.name));
      if (tools.has("start_background_task")) return "A background task is a child run of your configured worker, not another configured sub-agent. Use background tasks only for independent assignments. Give each child a self-contained brief and preserve the parent assignment's intent, exact size/protection instructions, and shared quantity/budget constraints. Never manufacture operator authority. Instrument scope is an instruction, not a hard host permission. Do not trade an instrument concurrently with its assigned child or repeat uncertain trading work automatically. An accepted start returns a durable run ID even when execution is queued; do not start that assignment again. After starting children and completing any independent work, finish your current turn. The host waits for the children and resumes you with their outcomes. Do not poll. Children publish directly; then summarize coverage and failures without republishing their memories. Stopping a task does not cancel exchange orders.";
      if (tools.has("stop_background_task")) return "Use stop_background_task only to stop a direct child of your current run. It does not stop siblings or cancel exchange orders. This permission does not allow you to start background tasks.";
      return undefined;
    })],
  });
}
