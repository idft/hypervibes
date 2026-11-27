import { copyDocumentValue } from "../db/document-value.js";
import { randomUUID } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { bodyHash, canonical } from "../canonical.js";
import { IndicatorDocuments } from "../db/indicator-schema.js";
import { getAgent } from "../db/agent-schema.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { indicatorEngine, indicatorLimits, indicatorWrapperVersion, type IndicatorActor, type IndicatorDescriptor, type IndicatorInput, type IndicatorSaveRequest } from "./contracts.js";
import { IndicatorError, parseIndicatorId, validateSource } from "./validation.js";
interface DeclarationMetadata { inputs: IndicatorInput[]; overlay: boolean }
export interface StoredIndicator { descriptor: IndicatorDescriptor; source: string; createdAt: number }
export interface IndicatorSaveResult { indicatorId: string; version: number; sourceHash: string }
export function indicatorPage(offset = 0, limit: number = indicatorLimits.listLimit) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > indicatorLimits.maxListLimit) throw new IndicatorError("Invalid indicator page");
  return { offset, limit };
}
function validateSave(request: IndicatorSaveRequest) {
  for (const [value, max, field] of [[request.name, 100, "name"], [request.description, 2000, "description"], [request.interpretation, 8000, "interpretation"]] as const) {
    if (typeof value !== "string" || value.length > max || (field === "name" && !value.trim())) throw new IndicatorError(`Invalid indicator ${field}`);
  }
  validateSource(request.source);
  if (request.indicatorId) {
    if (parseIndicatorId(request.indicatorId).kind !== "custom") throw new IndicatorError("Built-in indicators are read-only");
    if (!Number.isSafeInteger(request.expectedVersion) || request.expectedVersion! < 1) throw new IndicatorError("expectedVersion is required on updates");
  } else if (request.expectedVersion !== undefined) throw new IndicatorError("New indicators cannot specify expectedVersion");
}
export async function indicatorExistsTx(tx: Tx, agentId: string, id: string): Promise<boolean> { return Object.hasOwn((await tx.doc(IndicatorDocuments, agentId, null)).definitions, id); }
/** Immutable source history. VM validation runs outside the short document commit. */
export class IndicatorStore {
  constructor(private readonly database: SharedDatabase) {}
  private async agentTx(tx: Tx, agentId: string) {
    const agent = await getAgent(tx, agentId);
    if (!agent) throw new IndicatorError("Agent not found", 404);
    if (agent.state === "stopping" || agent.state === "stopped") throw new IndicatorError("Agent is being deleted", 409);
  }
  async assertAgent(agentId: string) { await this.database.documents((tx) => this.agentTx(tx, agentId)); }
  private async getTx(tx: Tx, agentId: string, id: string, version?: number): Promise<StoredIndicator> {
    const parsed = parseIndicatorId(id);
    if (parsed.kind !== "custom") throw new IndicatorError("Not a custom indicator");
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new IndicatorError("Invalid indicator version");
    await this.agentTx(tx, agentId);
    const state = await tx.doc(IndicatorDocuments, agentId, null), definition = state.definitions[parsed.uuid];
    if (!definition) throw new IndicatorError("Indicator not found", 404);
    const saved = state.versions[parsed.uuid]?.[String(version ?? definition.currentVersion)];
    if (!saved) throw new IndicatorError("Indicator version not found", 404);
    return copyDocumentValue({ source: saved.source, createdAt: saved.createdAt, descriptor: { id: `custom:${definition.id}`, builtIn: false, name: definition.name, description: definition.description, interpretation: definition.interpretation, version: saved.version, sourceHash: saved.sourceHash, inputs: saved.metadata.inputs, overlay: saved.metadata.overlay } });
  }
  async list(agentId: string) {
    return this.database.documents(async (tx) => {
      await this.agentTx(tx, agentId);
      const state = await tx.doc(IndicatorDocuments, agentId, null);
      const definitions = Object.values(state.definitions).sort((a, b) => b.updatedAt - a.updatedAt);
      return Promise.all(definitions.map((d) => this.getTx(tx, agentId, `custom:${d.id}`).then((e) => e.descriptor)));
    });
  }
  async get(agentId: string, id: string, version?: number): Promise<StoredIndicator> { return this.database.documents((tx) => this.getTx(tx, agentId, id, version)); }
  async versions(agentId: string, id: string, options: { offset?: number; limit?: number } = {}) {
    return this.database.documents(async (tx) => {
      await this.getTx(tx, agentId, id);
      const parsed = parseIndicatorId(id);
      if (parsed.kind !== "custom") throw new IndicatorError("Not a custom indicator");
      const { offset, limit } = indicatorPage(options.offset, options.limit);
      const state = await tx.doc(IndicatorDocuments, agentId, null);
      const rows = Object.values(state.versions[parsed.uuid] ?? {}).sort((a, b) => b.version - a.version).slice(offset, offset + limit + 1).map((v) => ({ version: v.version, sourceHash: v.sourceHash, createdAt: v.createdAt, actorKind: v.actor.kind }));
      return { versions: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    });
  }
  async save(agentId: string, request: IndicatorSaveRequest, operationKey: string, actor: IndicatorActor, validate: () => Promise<DeclarationMetadata>, signal?: AbortSignal, engineVersion: string = indicatorEngine.version): Promise<IndicatorSaveResult> {
    validateSave(request);
    if (!operationKey || operationKey.length > 200) throw new IndicatorError("Invalid indicator operation key");
    await this.assertAgent(agentId);
    const hash = bodyHash(canonical(request));
    const previousReceipt = await this.database.documents(async (tx) => {
      const operations = (await tx.doc(IndicatorDocuments, agentId, null)).operations;
      const receipt = Object.hasOwn(operations, JSON.stringify(operationKey)) ? operations[JSON.stringify(operationKey)] : undefined;
      if (receipt && receipt.hash !== hash) throw new IndicatorError("Operation key was used with different content", 409);
      return receipt ? copyDocumentValue(receipt.result) : undefined;
    });
    if (previousReceipt) return previousReceipt;
    const previous = request.indicatorId ? await this.get(agentId, request.indicatorId) : undefined;
    if (previous && request.expectedVersion !== previous.descriptor.version) throw new IndicatorError("Indicator changed; reread before saving", 409);
    const sourceChanged = !previous || previous.source !== request.source;
    if (sourceChanged && !request.validation) throw new IndicatorError("A real closed-candle validation window is required for source changes");
    signal?.throwIfAborted();
    const metadata = sourceChanged ? await validate() : { inputs: previous.descriptor.inputs, overlay: previous.descriptor.overlay };
    signal?.throwIfAborted();
    const uuid = previous ? parseIndicatorId(previous.descriptor.id) : undefined;
    const id = uuid?.kind === "custom" ? uuid.uuid : randomUUID();
    const sourceHash = bodyHash(request.source), now = Date.now();
    return this.database.documents(async (tx) => {
      signal?.throwIfAborted();
      await this.agentTx(tx, agentId);
      const state = await tx.doc(IndicatorDocuments, agentId, null);
      const receipt = Object.hasOwn(state.operations, JSON.stringify(operationKey)) ? state.operations[JSON.stringify(operationKey)] : undefined;
      if (receipt) {
        if (receipt.hash !== hash) throw new IndicatorError("Operation key was used with different content", 409);
        return copyDocumentValue(receipt.result);
      }
      const current = state.definitions[id];
      if (previous && (!current || current.currentVersion !== request.expectedVersion)) throw new IndicatorError("Indicator changed; reread before saving", 409);
      const version = current ? current.currentVersion + (sourceChanged ? 1 : 0) : 1;
      if (version > indicatorLimits.versions) throw new IndicatorError("Indicator source-version limit (200) reached", 409);
      if (!current && Object.keys(state.definitions).length >= indicatorLimits.customPerAgent) throw new IndicatorError("Custom indicator limit (100) reached", 409);
      state.definitions[id] = { id, name: request.name, description: request.description, interpretation: request.interpretation, currentVersion: version, createdAt: current?.createdAt ?? now, updatedAt: now };
      if (sourceChanged) {
        state.versions[id] ??= {};
        state.versions[id]![String(version)] = { version, source: request.source, sourceHash, metadata, engineVersion, wrapperVersion: indicatorWrapperVersion, createdAt: now, actor };
      }
      const result = { indicatorId: `custom:${id}`, version, sourceHash };
      state.operations[JSON.stringify(operationKey)] = { hash, result };
      return result;
    });
  }
}
