import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertAgent } from "../db/agent-schema.js";
import { putSubagentDefinition, putSubagentRun } from "../agents/subagent-documents.js";
import { defaultWorkerTriggers } from "../agents/worker-triggers.js";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import { AgentError } from "../agents/agent-input.js";
import { MemoryService } from "./memory-service.js";
import { InsightService } from "./insight-service.js";
import type { MemoryActor, MemoryAuthorization } from "./operations.js";

export async function memoryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "hv-memory-")), path = join(directory, "test.sqlite");
  const connection = openDatabase(path);
  let db = new SharedDatabase(connection);
  let now = 3600_000 * 100;
  for (const id of ["agent","other"]) await db.documents(tx => insertAgent(tx,{id,userId: "owner",name: id,creationRequestId: id,state: "ready",enabled: true,conversationId: null,initialProvider: null,initialModelId: null,error: null,tradingAccountAddress: null,createdAt: 0,updatedAt: 0}));
  const conversations = new Map([["analyst", 1], ["reviewer", 3], ["foreign", 4]]);
  for (const [id, agent] of [["analyst", "agent"], ["reviewer", "agent"], ["foreign", "other"]]) {
    const config = { id: id!, agentId: agent!, kind: "worker" as const, name: id!, description: "", instructions: "Observe", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: [] as string[], triggers: {...defaultWorkerTriggers}, templateOrigin: null, enabled: true, archived: false, delegatable: true, persistent: false, conversationId: null, schedule: "", delaySeconds: 30, nextRunAt: null, completion: "save" as const, timeoutSeconds: 900, createdAt: 0, updatedAt: 0 };
    await db.documents(async tx => {
      await putSubagentDefinition(tx,config);
      await putSubagentRun(tx,{id: `run-${id}`,agentId: agent!,subagentId: id!,requestId: `request-${id}`,parentRunId: null,childLabel: null,instrument: null,startHash: null,source: "schedule",task: "Evaluate",config,status: "running",phase: "executing",deadlineAt: null,deliveredAt: null,taskId: null,conversationId: conversations.get(id!)!,result: "",createdAt: 0,finishedAt: null,reportedAt: null});
    });
  }
  const operator: MemoryActor = { agentId: "agent", userId: "owner", subagentId: null, runId: null, conversationId: null, toolTaskId: null };
  const actor = (id: string): MemoryActor => ({ ...operator, userId: null, subagentId: id, runId: `run-${id}`, conversationId: conversations.get(id)!, toolTaskId: 2 });
  // Explicit test-only authority. Production must supply the persisted execution
  // resolver; these services are intentionally not registered as tools yet.
  const authorize: MemoryAuthorization = async (_tx, who, capability, target) => {
    if (who.userId === "owner") return;
    if (capability === "publish_research" && who.subagentId === "analyst") return;
    if (["publish_review", "append_insight", "replace_insights"].includes(capability) && who.subagentId === "reviewer" && (target === undefined || target === null || target === "analyst")) return;
    if (capability === "record_trade_decision" && who.subagentId === "analyst") return;
    throw new AgentError("Capability or target not permitted", 403);
  };
  const services = () => ({ memory: new MemoryService(db, authorize, () => now), insight: new InsightService(db, authorize, () => now) });
  return {
    get db() { return db; }, get now() { return now; }, set now(value: number) { now = value; }, operator, analyst: actor("analyst"), reviewer: actor("reviewer"), services,
    async reopen() { await db.close(); db = new SharedDatabase(openDatabase(path)); return services(); },
    async close() { await db.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}
export function researchInput(boundary: number, patch: Record<string, unknown> = {}) {
  return { topic: "trend_setup", instrument: "BTC", interval: "1h", summary: "Mixed momentum near support", content: "Facts: close > EMA20 > EMA50. Interpretation: a trend hypothesis with conflicting momentum; assess the evidence before acting.", evidenceAsOf: boundary, ...patch };
}
export const researchRequirement = [{ subagentId: "analyst", topic: "trend_setup", interval: "1h", maxAgeSeconds: 3600 }];
