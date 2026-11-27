import { copyDocumentValue } from "../db/document-value.js";
import { memoryDocuments } from "./documents.js";
import { getAgent } from "../db/agent-schema.js";
import { readSubagentDefinitions } from "../agents/subagent-documents.js";
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { AgentError } from "../agents/agent-input.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { insightMutation, insightScope, type InsightScope, type InsightSnapshot } from "./insight-contracts.js";
import { memoryRef, parseMemoryRef, timestamp } from "./memory-contracts.js";
import { assertActiveActor, operationReplay, requestHash, saveOperation, type MemoryActor, type MemoryAuthorization } from "./operations.js";
import { fields, integer } from "./validation.js";

export type InsightRevision = {
  scope: InsightScope; version: number; content: string;
  operation: "append" | "replace"; reason: string; createdAt: number; evidenceRefs: string[];
  userId: string | null; producerSubagentId: string | null; sourceRunId: string | null;
}
export const insightDocuments = defineDocFamily({kind: "hv.insights",scope: "session",family: true,version: 1,initial: (_seed: null): {revisions: InsightRevision[]} => { void _seed; return {revisions: []}; },checkpointWhen: () => true});
export class InsightConflict extends AgentError {
  constructor(readonly currentVersion: number) { super(`Insights changed to v${currentVersion}; reread and reconcile your draft`, 409); }
}
export class InsightService {
  constructor(private readonly db: SharedDatabase, private readonly authorize: MemoryAuthorization, private readonly clock: () => number = Date.now) {}
  private async checkScope(tx: Tx, agentId: string, scope: InsightScope) {
    if (!await getAgent(tx,agentId)) throw new AgentError("Agent not found",404);
    if (scope.kind === "worker" && !(await readSubagentDefinitions(tx,agentId)).some(row => row.id === scope.subagentId && row.kind === "worker")) throw new AgentError("Worker not found in this Agent",404);
  }
  private set(tx: Tx, agentId: string, scope: InsightScope) {
    return tx.doc(insightDocuments,JSON.stringify([agentId,scope.kind,scope.kind === "worker" ? scope.subagentId : null]),null);
  }
  async snapshotTx(tx: Tx, agentId: string, scope: InsightScope): Promise<InsightSnapshot> {
    await this.checkScope(tx,agentId,scope);
    const row = (await this.set(tx,agentId,scope)).revisions.at(-1);
    return {scope,version: row?.version ?? 0,content: row?.content ?? ""};
  }
  current(agentId: string, value: unknown) {
    const scope = insightScope(value);
    return this.db.documents((tx) => this.snapshotTx(tx, agentId, scope));
  }
  append(actor: MemoryActor, key: string, input: unknown) { return this.mutate(actor, key, "append", input); }
  replace(actor: MemoryActor, key: string, input: unknown) { return this.mutate(actor, key, "replace", input); }
  private async mutate(actor: MemoryActor, key: string, operation: "append" | "replace", value: unknown) {
    const input = insightMutation(value, operation), kind = operation === "append" ? "append_insight" : "replace_insights";
    const hash = requestHash(actor, kind, input);
    return this.db.documents(async (tx) => {
      const replay = await operationReplay<{ scope: InsightScope; version: number }>(tx, actor, key, kind, hash);
      if (replay) return replay;
      const now = timestamp(this.clock());
      await assertActiveActor(tx, actor);
      await this.authorize(tx, actor, kind, input.scope.kind === "worker" ? input.scope.subagentId : null);
      await this.checkScope(tx, actor.agentId, input.scope);
      const set = await this.set(tx,actor.agentId,input.scope), previous = set.revisions.at(-1);
      const currentVersion = previous?.version ?? 0;
      if (operation === "replace" && currentVersion !== input.expectedVersion) throw new InsightConflict(currentVersion);
      let content = input.content;
      const refs = new Set(input.evidenceRefs.map(parseMemoryRef));
      if (operation === "append" && previous) {
        content = previous.content ? `${previous.content}\n\n---\n\n${content}` : content;
        for (const ref of previous.evidenceRefs) refs.add(parseMemoryRef(ref));
      }
      if (content.length > 8000) throw new AgentError("Insight document exceeds 8,000 characters; reread and consolidate using replace",409);
      const memories = (await tx.doc(memoryDocuments,actor.agentId,null)).publications;
      for (const ref of refs) if (!memories.some(row => row.number === ref)) throw new AgentError("Evidence memory not found in this Agent",404);
      const version = integer(currentVersion+1,1,Number.MAX_SAFE_INTEGER-1,"insight version");
      set.revisions.push({scope: input.scope,version,content,operation,reason: input.reason,createdAt: now,userId: actor.userId,producerSubagentId: actor.subagentId,sourceRunId: actor.runId,evidenceRefs: [...refs].sort((a,b) => a-b).map(memoryRef)});
      return saveOperation(tx, actor, key, kind, hash, { scope: input.scope, version }, now);
    });
  }
  async revision(agentId: string, value: unknown, version: number): Promise<InsightRevision> {
    const scope = insightScope(value);
    integer(version, 1, Number.MAX_SAFE_INTEGER - 1, "revision version");
    return this.db.documents(async (tx) => {
      await this.checkScope(tx, agentId, scope);
      const set = await this.set(tx, agentId, scope);
      const row = set.revisions.find(row => row.version === version);
      if (!row) throw new AgentError("Insight revision not found",404);
      return copyDocumentValue(row);
    });
  }
  async history(agentId: string, value: unknown, options: unknown = {}) {
    const scope = insightScope(value), input = fields(options, ["beforeVersion", "limit"]);
    const before = input.beforeVersion === undefined ? Number.MAX_SAFE_INTEGER : integer(input.beforeVersion, 1, Number.MAX_SAFE_INTEGER, "history cursor");
    const limit = input.limit === undefined ? 25 : integer(input.limit, 1, 25, "history page size");
    return this.db.documents(async (tx) => {
      await this.checkScope(tx, agentId, scope);
      const set = await this.set(tx, agentId, scope);
      const rows = set.revisions.filter(row => row.version < before).sort((a,b) => b.version-a.version).slice(0,limit+1);
      const items = rows.slice(0,limit).map(row => ({scope: row.scope,version: row.version,operation: row.operation,reason: row.reason,createdAt: row.createdAt,userId: row.userId,producerSubagentId: row.producerSubagentId,sourceRunId: row.sourceRunId}));
      return { items: copyDocumentValue(items), nextBeforeVersion: rows.length > limit ? items.at(-1)!.version : null };
    });
  }
}

export async function deleteInsightDocuments(tx: Tx, agentId: string, workerIds: string[]) {
  await tx.retireDoc(insightDocuments,JSON.stringify([agentId,"agent",null]));
  for (const workerId of workerIds) await tx.retireDoc(insightDocuments,JSON.stringify([agentId,"worker",workerId]));
}
