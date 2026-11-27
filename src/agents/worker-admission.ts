import { defineDocFamily, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { SubagentRun } from "../db/subagent-schema.js";
import { RunReceipt, type SubagentExtension } from "./subagent-extension.js";
import { copyDocumentValue } from "../db/document-value.js";
import { AgentError } from "./agent-input.js";

/** Agent-local frozen admission and native execution are committed together.
 * The application run/inbox remains a separate recoverable dispatch intent.
 */
export const WorkerAdmissionDoc = defineDocFamily<{ run: SubagentRun | null; taskId: number | null }, null>({
  kind: "hv.worker-admission", version: 1, family: true, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ run: null, taskId: null }), checkpointWhen: () => false,
});

export async function admitWorkerTask(tx: Tx, conversationId: ConversationId, runner: SubagentExtension["runner"], run: SubagentRun, reportOnly = false, owner: TaskId | null = null): Promise<number> {
  const key = reportOnly ? `${run.id}:report` : run.id;
  const admission = await tx.doc(WorkerAdmissionDoc, conversationId, key, null);
  const receipt = await tx.doc(RunReceipt, conversationId, key, null);
  if (admission.run && (admission.run.agentId !== run.agentId || admission.run.subagentId !== run.subagentId || admission.run.requestId !== run.requestId || admission.run.task !== run.task)) throw new AgentError("Worker admission ID was already used", 409);
  if (receipt.taskId === null) {
    receipt.taskId = await tx.createTask(runner, { runId: run.id, reportOnly }, owner === null
      ? { ownership: { kind: "conversation" }, conversationId, background: true }
      : { ownership: { kind: "task", taskId: owner }, background: false });
  }
  admission.run ??= copyDocumentValue(run);
  admission.taskId = receipt.taskId;
  return receipt.taskId;
}
