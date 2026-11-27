type JsonShape<T> = T extends readonly (infer V)[] ? JsonShape<V>[] : T extends object ? { [K in keyof T]: JsonShape<T[K]> } : T;
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { ChartContext, ChartDocument } from "../charts/contracts.js";
export type ChartHistory = { past: { document: ChartDocument; label: string }[]; future: { document: ChartDocument; label: string }[]; label: string };
export type ChartLayoutRecord = { id: string; document: ChartDocument; revision: number; history: ChartHistory; updatedAt: number };
export type ChartSnapshotRecord = { id: string; context: ChartContext; image: string | null; requestHash: string };
export type ChartDocuments = { layouts: Record<string, ChartLayoutRecord>; snapshots: Record<string, ChartSnapshotRecord>; operations: Record<string, { hash: string; result: string }> };
export const ChartDocuments = defineDocFamily<JsonShape<ChartDocuments>, null>({ kind: "hv.charts", scope: "session", family: true, version: 1, initial: () => ({ layouts: {}, snapshots: {}, operations: {} }), checkpointWhen: () => true });

export async function deleteAgentCharts(tx: Tx, agentId: string): Promise<void> { await tx.retireDoc(ChartDocuments, agentId); }
