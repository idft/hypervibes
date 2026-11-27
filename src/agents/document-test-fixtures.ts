import { ExecutionContextService } from "./execution-context.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { putAuthRecord } from "../db/auth-schema.js";
import type { SubagentRow, SubagentRun } from "../db/subagent-schema.js";
import { SubagentDefinitionDoc, SubagentRunDoc, putSubagentDefinition, putSubagentRun } from "./subagent-documents.js";

export async function patchDefinition(database: SharedDatabase, id: string, patch: Partial<SubagentRow>) {
  await database.documents(async (tx) => {
    const row = (await tx.doc(SubagentDefinitionDoc, id, null)).value;
    if (!row) throw new Error("Missing fixture definition");
    await putSubagentDefinition(tx, { ...row, ...patch });
  });
}
export async function patchRun(database: SharedDatabase, id: string, patch: Partial<SubagentRun>) {
  await database.documents(async (tx) => {
    const row = (await tx.doc(SubagentRunDoc, id, null)).value;
    if (!row) throw new Error("Missing fixture run");
    await putSubagentRun(tx, { ...row, ...patch });
  });
}
export async function seedUsers(database: SharedDatabase, users: { id: string; name: string; email: string }[] = [{ id: "owner", name: "Owner", email: "owner@example.test" }]) {
  await database.documents(async (tx) => {
    for (const user of users) await putAuthRecord(tx, "hvUsers", { ...user, emailVerified: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  });
}
export async function seedRun(database: SharedDatabase, row: Pick<SubagentRun, "id" | "agentId" | "subagentId" | "requestId" | "source" | "task" | "config" | "createdAt"> & Partial<SubagentRun>) {
  await database.documents(async (tx) => {
    const run: SubagentRun = { parentRunId: null, childLabel: null, instrument: null, startHash: null, status: "queued", phase: "queued", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null, result: "", finishedAt: null, reportedAt: null, ...row };
    await putSubagentRun(tx, run);
    await new ExecutionContextService(database).snapshotRunTx(tx, run);
  });
}
