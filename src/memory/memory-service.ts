import { enqueueWorkerEvent } from "../agents/worker-events.js";
import type { Tx } from "@earendil-works/pi-durable";
import { AgentError } from "../agents/agent-input.js";
import { candleIntervals } from "../agents/candle-intervals.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { artifactDocuments, artifactVisible } from "../research/artifacts.js";
import { assertActiveActor, operationReplay, requestHash, saveOperation, type MemoryActor, type MemoryAuthorization } from "./operations.js";
import { instrument, interval, memoryKinds, memoryRef, parseMemoryRef, publicationInput, researchRequirements, timestamp, topic, type MemoryDetail, type MemoryKind, type MemoryMetadata, type MemoryReplacements, type ResearchStatus } from "./memory-contracts.js";
import { choice, fields, integer, text } from "./validation.js";

import { memoryDocuments, type MemoryPublication as Row } from "./documents.js";
export interface PublicationResult { ref: string; kind: MemoryKind; createdAt: number; validUntil: number | null }
/** Host validity cap: research cannot claim validity longer than this past its evidence. */
export const maxResearchAgeSeconds = 7 * 86400;
function researchStatus(row: Row, now: number) {
  const width = candleIntervals[row.interval as keyof typeof candleIntervals] * 1000;
  return row.kind !== "research" ? "durable" : row.retracted_at !== null ? "retracted" : row.evidence_as_of! > now || !width || row.evidence_as_of! % width !== 0 ? "invalid_evidence" : row.valid_until! <= now ? "stale" : "fresh";
}
function metadata(row: Row, replacements?: MemoryReplacements): MemoryMetadata {
  return { correctedBy: replacements?.correctedBy ?? null, supersededBy: replacements?.supersededBy ?? null, status: row.status, ref: memoryRef(row.number), kind: row.kind, topic: row.topic, instrument: row.instrument, interval: row.interval, summary: row.summary, createdAt: row.created_at, evidenceAsOf: row.evidence_as_of, validUntil: row.valid_until, producerSubagentId: row.producer_subagent_id, sourceRunId: row.source_run_id, retractedAt: row.retracted_at, retractionReason: row.retraction_reason };
}
export class MemoryService {
  constructor(private readonly db: SharedDatabase, private readonly authorize: MemoryAuthorization, private readonly clock: () => number = Date.now) {}
  publishResearch(actor: MemoryActor, key: string, input: unknown) { return this.publish(actor, key, "research", input); }
  recordDecision(actor: MemoryActor, key: string, input: unknown) { return this.publish(actor, key, "decision", input); }
  publishReview(actor: MemoryActor, key: string, input: unknown) { return this.publish(actor, key, "review", input); }
  private async publish(actor: MemoryActor, key: string, kind: MemoryKind, value: unknown): Promise<PublicationResult> {
    const input = publicationInput(kind, value);
    const operation = kind === "research" ? "publish_research" : kind === "decision" ? "record_trade_decision" : "publish_review";
    const hash = requestHash(actor, operation, input);
    return this.db.documents(async (tx) => {
      const replay = await operationReplay<PublicationResult>(tx, actor, key, operation, hash);
      if (replay) return replay;
      const now = timestamp(this.clock());
      await assertActiveActor(tx, actor);
      await this.authorize(tx, actor, operation);
      let deadline: number | null = null;
      if (input.kind === "research") {
        const width = candleIntervals[interval(input.interval)] * 1000;
        if (input.evidenceAsOf > now || input.evidenceAsOf % width !== 0) throw new AgentError("Evidence must be an aligned closed-candle end boundary in UTC milliseconds, not in the future");
        // Two bars is a fallback, not a strategy limit. Explicit analyst deadlines
        // may be shorter or longer, but never exceed the evidence-based ceiling.
        deadline = timestamp(Math.min(input.requestedValidUntil ?? input.evidenceAsOf + 2 * width, input.evidenceAsOf + maxResearchAgeSeconds * 1000));
        if (deadline <= input.evidenceAsOf) throw new AgentError("Research validity must follow its evidence boundary");
      }
      const cited = input.kind === "decision" ? input.payload.researchRefs : input.kind === "review" ? input.payload.memoryRefs : [];
      const links = [...input.links];
      for (const ref of cited) if (!links.some((link) => link.ref === ref && link.relation === (kind === "review" ? "reviews" : "based_on"))) links.push({ ref, relation: kind === "review" ? "reviews" : "based_on" });
      if (links.length > 20) throw new AgentError("At most 20 combined memory relationships");
      for (const link of links) {
        const target = await this.row(tx, actor.agentId, parseMemoryRef(link.ref));
        if (input.kind === "decision" && input.payload.researchRefs.includes(link.ref) && target.kind !== "research") throw new AgentError("Decision research refs must identify research publications");
        if (link.relation === "corrects" || link.relation === "supersedes") {
          if (input.kind !== "research" || target.kind !== "research" || target.producer_subagent_id !== actor.subagentId || target.instrument !== input.instrument || target.topic !== input.topic || target.interval !== input.interval) throw new AgentError("Corrections and supersessions require the same research producer and stream");
          if (link.relation === "corrects") {
            if (input.evidenceAsOf !== target.evidence_as_of) throw new AgentError("A correction requires the same evidence boundary; use supersedes for newer evidence");
            deadline = Math.min(deadline!, target.valid_until!);
          } else if (input.evidenceAsOf <= target.evidence_as_of!) throw new AgentError("Supersession requires strictly newer evidence; use corrects for the same evidence boundary");
        }
      }
      const artifacts = await tx.doc(artifactDocuments,actor.agentId,null);
      const library = artifacts.items;
      const state = await tx.doc(memoryDocuments, actor.agentId, null);
      for (const id of input.artifactIds) if (!artifactVisible(library, state.publications, id, now)) throw new AgentError("Artifact unavailable, foreign, or expired", 404);
      if (input.artifactIds.length && (library.reduce((sum, item) => sum + item.size, 0) > 100 * 1024 * 1024 || library.length > 2000)) throw new AgentError("Artifact retention quota exceeded", 409);
      const number = integer(state.nextNumber++, 1, Number.MAX_SAFE_INTEGER - 1, "next memory number");
      state.publications.push({ number, status: "", kind, topic: input.topic, instrument: input.instrument, interval: input.interval, summary: input.summary, content: input.content, payload: JSON.stringify(input.payload), created_at: now, evidence_as_of: input.kind === "research" ? input.evidenceAsOf : null, valid_until: deadline, producer_subagent_id: actor.subagentId, source_run_id: actor.runId, conversation_id: actor.conversationId, tool_task_id: actor.toolTaskId, retracted_at: null, retraction_reason: null, links: links.map(link => ({target_number: parseMemoryRef(link.ref), relation: link.relation})), artifactIds: [...input.artifactIds] });
      if (kind === "research") await enqueueWorkerEvent(tx, actor.agentId, `research:${number}`, {
        intent: "evaluation", reason: "research", task: `Evaluate newly published research ${memoryRef(number)}. Read the full report and current account state; decide independently whether any action is warranted.`,
        callerSubagentId: actor.subagentId, callerRunId: actor.runId, researchRefs: [memoryRef(number)],
      }, now);
      return saveOperation(tx, actor, key, operation, hash, { ref: memoryRef(number), kind, createdAt: now, validUntil: deadline }, now);
    });
  }
  private async replacements(tx: Tx, agentId: string, numbers: number[]): Promise<Map<number, MemoryReplacements>> {
    const state = await tx.doc(memoryDocuments, agentId, null);
    const result = new Map<number, MemoryReplacements>();
    for (const row of state.publications) for (const link of row.links) {
      if (!numbers.includes(link.target_number) || !["corrects", "supersedes"].includes(link.relation)) continue;
      const item = result.get(link.target_number) ?? {correctedBy: null, supersededBy: null};
      if (link.relation === "corrects") item.correctedBy = memoryRef(row.number);
      else item.supersededBy = memoryRef(row.number);
      result.set(link.target_number, item);
    }
    return result;
  }
  private async row(tx: Tx, agentId: string, number: number): Promise<Row> {
    const row = (await tx.doc(memoryDocuments, agentId, null)).publications.find(item => item.number === number);
    if (!row) throw new AgentError("Memory not found in this Agent", 404);
    return {...row, status: researchStatus(row, this.clock())};
  }
  async get(agentId: string, ref: string): Promise<MemoryDetail> {
    const number = parseMemoryRef(ref);
    return this.db.documents(async (tx) => {
      const row = await this.row(tx, agentId, number);
      const links = [...row.links].sort((a,b) => a.target_number - b.target_number || a.relation.localeCompare(b.relation));
      const artifacts = row.artifactIds.slice().sort().map(artifact_id => ({artifact_id}));
      const replacements = await this.replacements(tx, agentId, [number]);
      return { ...metadata(row, replacements.get(number)), content: row.content, payload: JSON.parse(row.payload) as MemoryDetail["payload"], links: links.map((link) => ({ ref: memoryRef(link.target_number), relation: link.relation })), artifactIds: artifacts.map((item) => item.artifact_id), conversationId: row.conversation_id, toolTaskId: row.tool_task_id };
    });
  }
  async list(agentId: string, value: unknown = {}) {
    const filter = fields(value, ["kind", "instrument", "topic", "interval", "producerSubagentId", "sourceRunId", "query", "status", "start", "end", "limit", "cursor"]);
    const kind = filter.kind === undefined ? "" : choice(filter.kind, memoryKinds);
    const coin = filter.instrument === undefined ? "" : instrument(filter.instrument);
    const stream = filter.topic === undefined ? "" : topic(filter.topic);
    const width = filter.interval === undefined ? "" : interval(filter.interval);
    const producer = filter.producerSubagentId === undefined ? "" : text(filter.producerSubagentId, 100, "producer ID");
    const run = filter.sourceRunId === undefined ? "" : text(filter.sourceRunId, 100, "run ID");
    const query = filter.query === undefined ? "" : text(filter.query, 200, "search", true);
    const status = filter.status === undefined ? "" : choice(filter.status, ["durable", "missing", "fresh", "stale", "retracted", "invalid_evidence"]);
    const start = filter.start === undefined ? 0 : timestamp(filter.start), end = filter.end === undefined ? Number.MAX_SAFE_INTEGER : timestamp(filter.end);
    if (end <= start) throw new AgentError("Invalid memory time window");
    const limit = filter.limit === undefined ? 25 : integer(filter.limit, 1, 50, "page size");
    const cursor = filter.cursor == null ? null : fields(filter.cursor, ["createdAt", "ref"]);
    const time = cursor ? timestamp(cursor.createdAt) : Number.MAX_SAFE_INTEGER;
    const number = cursor ? parseMemoryRef(text(cursor.ref, 32, "cursor reference")) : Number.MAX_SAFE_INTEGER;
    return this.db.documents(async (tx) => {
      const rows = (await tx.doc(memoryDocuments, agentId, null)).publications.map(row => ({...row, status: researchStatus(row, this.clock())})).filter(row => row.created_at >= start && row.created_at < end && (!status || row.status === status) && (!kind || row.kind === kind) && (!coin || row.instrument === coin) && (!stream || row.topic === stream) && (!width || row.interval === width) && (!producer || row.producer_subagent_id === producer) && (!run || row.source_run_id === run) && (!query || row.summary.toLowerCase().includes(query.toLowerCase())) && (row.created_at < time || row.created_at === time && row.number < number)).sort((a,b) => b.created_at - a.created_at || b.number - a.number).slice(0,limit+1);
      const page = rows.slice(0, limit), replacements = await this.replacements(tx, agentId, page.map((row) => row.number));
      const items = page.map((row) => metadata(row, replacements.get(row.number))), last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, ref: last.ref } : null };
    });
  }
  /** Advisory current-research retrieval for caller-supplied stream requirements. */
  tradingContext(agentId: string, coin: string, value: unknown) {
    return this.db.documents((tx) => this.tradingContextTx(tx, agentId, coin, value));
  }
  async tradingContextTx(tx: Tx, agentId: string, coin: string, value: unknown) {
    instrument(coin);
    const requirements = researchRequirements(value);
    const now = timestamp(this.clock());
    const items = [];
    for (const requirement of requirements) {
      // Select the latest BEFORE evaluating freshness: never resurrect older reports.
      const found = (await tx.doc(memoryDocuments, agentId, null)).publications.filter(row => row.kind === "research" && row.instrument === coin && row.topic === requirement.topic && row.interval === requirement.interval && row.producer_subagent_id === requirement.subagentId).sort((a,b) => b.number - a.number)[0];
      const row = found ? {...found, status: researchStatus(found, now)} : undefined;
      const status = (row?.status ?? "missing") as ResearchStatus;
      const consumerValidUntil = row ? Math.min(row.valid_until!, row.evidence_as_of! + requirement.maxAgeSeconds * 1000) : null;
      const consumerStatus: ResearchStatus = status === "fresh" && now >= consumerValidUntil! ? "stale" : status;
      items.push({ producerSubagentId: requirement.subagentId, topic: requirement.topic, interval: requirement.interval, ref: row ? memoryRef(row.number) : null, status, evidenceAsOf: row?.evidence_as_of ?? null, validUntil: row?.valid_until ?? null, maxAgeSeconds: requirement.maxAgeSeconds, consumerStatus, consumerValidUntil, summary: consumerStatus === "fresh" ? row!.summary : null });
    }
    const replacements = await this.replacements(tx, agentId, items.flatMap((item) => item.ref ? [parseMemoryRef(item.ref)] : []));
    // Publication age and caller-specific age requirements are separate. Neither
    // freshness nor absence of a replacement implies suitability for a trade.
    return { observedAt: now, instrument: coin, requirements: items.map((item) => ({ ...item, correctedBy: item.ref ? replacements.get(parseMemoryRef(item.ref))?.correctedBy ?? null : null, supersededBy: item.ref ? replacements.get(parseMemoryRef(item.ref))?.supersededBy ?? null : null })) };
  }
}