import type { WorkerTriggers, WorkerRequestPayload } from "../agents/worker-triggers.js";

/** Application-owned worker configuration. */
export type SubagentRow = {
  id: string;
  agentId: string;
  kind: "orchestrator" | "worker";
  name: string;
  description: string;
  instructions: string;
  provider: string;
  modelId: string;
  thinkingLevel: string;
  tools: string[];
  triggers: WorkerTriggers;
  templateOrigin: { id: string; version: number; hash: string } | null;
  enabled: boolean;
  archived: boolean;
  delegatable: boolean;
  persistent: boolean;
  conversationId: number | null;
  schedule: string;
  delaySeconds: number;
  nextRunAt: number | null;
  completion: "save" | "notify" | "wake";
  timeoutSeconds: number;
  createdAt: number;
  updatedAt: number;
};

export type SubagentRun = {
  id: string;
  agentId: string;
  subagentId: string;
  requestId: string;
  parentRunId: string | null;
  childLabel: string | null;
  instrument: string | null;
  startHash: string | null;
  source: "manual" | "schedule" | "delegation" | "event";
  task: string;
  config: SubagentRow;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";
  phase: "queued" | "executing" | "waiting" | "settled";
  deadlineAt: number | null;
  deliveredAt: number | null;
  taskId: number | null;
  conversationId: number | null;
  result: string;
  createdAt: number;
  finishedAt: number | null;
  reportedAt: number | null;
};

export type WorkerSubscription = {
  subagentId: string;
  eventType: string;
  sourceId: string;
  activatedAt: number;
};

export type WorkerRequest = {
  id: string;
  agentId: string;
  subagentId: string;
  eventKey: string;
  payload: WorkerRequestPayload;
  createdAt: number;
  runId: string | null;
  discardedReason: string | null;
};
