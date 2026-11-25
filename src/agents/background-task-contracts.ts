import { Type } from "typebox";
import type { SubagentRun } from "../db/subagent-schema.js";
import type { MemoryActor } from "../memory/operations.js";

export const backgroundTaskToolNames = ["start_background_task", "stop_background_task"] as const;
export const backgroundTaskLimit = 32;
export const StartBackgroundTaskSchema = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 120 }),
  task: Type.String({ minLength: 1, maxLength: 12000 }),
  instrument: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
}, { additionalProperties: false });
export const StopBackgroundTaskSchema = Type.Object({ run_id: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false });
export interface StartBackgroundTaskInput { label: string; task: string; instrument?: string }

/** The owning runner provides serialization, durable dispatch and trusted stop. */
export interface BackgroundTaskHost {
  execute<T>(agentId: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  internalRun(agentId: string, id: string): Promise<SubagentRun>;
  dispatch(run: SubagentRun): Promise<void>;
  dispatchDeferred(run: SubagentRun, error: unknown): void;
  stop(agentId: string, runId: string): Promise<void>;
  changed(agentId: string, subagentId: string): void;
}
export interface BackgroundTaskOperations {
  start(agentId: string, args: StartBackgroundTaskInput, caller: { actor: MemoryActor }, signal?: AbortSignal): Promise<SubagentRun>;
  stopChild(agentId: string, runId: string, actor: MemoryActor, signal?: AbortSignal): Promise<SubagentRun>;
}
