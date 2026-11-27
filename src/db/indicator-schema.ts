type JsonShape<T> = T extends readonly (infer V)[] ? JsonShape<V>[] : T extends object ? { [K in keyof T]: JsonShape<T[K]> } : T;
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { IndicatorActor, IndicatorInput } from "../indicators/contracts.js";
export type IndicatorDefinition = { id: string; name: string; description: string; interpretation: string; currentVersion: number; createdAt: number; updatedAt: number };
export type IndicatorVersion = { version: number; source: string; sourceHash: string; metadata: { inputs: IndicatorInput[]; overlay: boolean }; engineVersion: string; wrapperVersion: number; createdAt: number; actor: IndicatorActor };
export type IndicatorDocuments = { definitions: Record<string, IndicatorDefinition>; versions: Record<string, Record<string, IndicatorVersion>>; operations: Record<string, { hash: string; result: { indicatorId: string; version: number; sourceHash: string } }> };
export const IndicatorDocuments = defineDocFamily<JsonShape<IndicatorDocuments>, null>({ kind: "hv.indicators", version: 1, scope: "session", family: true, initial: () => ({ definitions: {}, versions: {}, operations: {} }), checkpointWhen: () => true });

export async function deleteAgentIndicators(tx: Tx, agentId: string): Promise<void> { await tx.retireDoc(IndicatorDocuments, agentId); }
