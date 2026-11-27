import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, defineTask, type ConversationId } from "@earendil-works/pi-durable";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../db/database.js";
import { SharedDatabase } from "../../db/shared-database.js";
import { lockProfile } from "../../db/profile-lock.js";
import { insertAgent, getAgent } from "../../db/agent-schema.js";
import { putAuthRecord } from "../../db/auth-schema.js";
import { copyDocumentValue } from "../../db/document-value.js";
import { runContextDocuments, runContextKey } from "../../db/execution-schema.js";
import type { SubagentRow, SubagentRun } from "../../db/subagent-schema.js";
import { putSubagentDefinition, putSubagentRun, readSubagentRuns, SubagentDefinitionDoc, SubagentRunDoc } from "../subagent-documents.js";
import { RunReceipt } from "../subagent-extension.js";
import { admitWorkerTask, WorkerAdmissionDoc } from "../worker-admission.js";
import { defaultWorkerTriggers } from "../worker-triggers.js";

const agentId = "crash-agent";
const runId = "crash-run";
const worker: SubagentRow = {
  id: "crash-worker", agentId, kind: "worker", name: "Frozen worker", description: "", instructions: "Keep the original frozen instructions.",
  provider: "never-called", modelId: "never-called", thinkingLevel: "", tools: ["get_account"], triggers: defaultWorkerTriggers,
  templateOrigin: null, enabled: true, archived: false, delegatable: true, persistent: false, conversationId: null,
  schedule: "", delaySeconds: 1, nextRunAt: null, completion: "save", timeoutSeconds: 900, createdAt: 1, updatedAt: 1,
};
const run: SubagentRun = {
  id: runId, agentId, subagentId: worker.id, requestId: "manual:crash", parentRunId: null, childLabel: null, instrument: null, startHash: null,
  source: "manual", task: "Observe without effects", config: worker, status: "queued", phase: "executing", deadlineAt: 900001,
  deliveredAt: null, taskId: null, conversationId: null, result: "", createdAt: 1, finishedAt: null, reportedAt: null,
};

// Only admission is under test. This native task has the production runner's
// input/checkpoint contract; the document-only Session cannot execute phases.
type RunnerState = { phase: "start" } | { phase: "execute"; child: number; reports?: string[] } | { phase: "resume"; child: number; reports: string[] } | { phase: "report" };
const unexpectedExecution = async (): Promise<never> => { throw new Error("Admission recovery must not execute worker effects"); };
const runner = defineTask<{ runId: string; reportOnly?: boolean }, RunnerState, null>({
  name: "hv.subagent-runner", version: 1, initial: () => ({ phase: "start" }),
  phases: { start: unexpectedExecution, execute: unexpectedExecution, resume: unexpectedExecution, report: unexpectedExecution },
  abort: unexpectedExecution,
});

async function main() {
  const [path, mode] = process.argv.slice(2);
  if (!path || !["before-commit", "after-commit", "recover"].includes(mode ?? "")) throw new Error("Expected disposable path and crash/recovery mode");
  const database = new SharedDatabase(openDatabase(path));
  await database.ready();
  const release = await lockProfile(path, (error) => { throw error; });
  const storage = await database.agentStorage(agentId);
  const session = createSession(storage);
  try {
    if (mode !== "recover") {
      const conversation = await session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
      await database.documents(async (tx) => {
        await putAuthRecord(tx, "hvUsers", { id: "crash-owner", name: "Owner", email: "crash@example.test" });
        await insertAgent(tx, { id: agentId, userId: "crash-owner", name: "Crash fixture", creationRequestId: "create-crash", state: "ready", enabled: true, conversationId: conversation.id, initialProvider: worker.provider, initialModelId: worker.modelId, error: null, tradingAccountAddress: null, createdAt: 1, updatedAt: 1 });
        await putSubagentDefinition(tx, worker);
        await putSubagentRun(tx, run);
        (await tx.doc(runContextDocuments, runContextKey(agentId, runId), null)).context = { version: 2, instructions: worker.instructions, insights: null, insightStatus: "snapshot" };
      });
      const taskId = await session.commit(async (tx) => {
        const id = await admitWorkerTask(tx, conversation.id, runner, run);
        if (mode === "before-commit") process.kill(process.pid, "SIGKILL");
        return id;
      }, context);
      // The native commit is acknowledged, but the application run's taskId is
      // still null. A hard kill must not turn this window into duplicate work.
      writeSync(1, JSON.stringify({ taskId }) + "\n");
      process.kill(process.pid, "SIGKILL");
      throw new Error("SIGKILL did not stop the fixture");
    }

    const saved = await database.documents(async (tx) => {
      const agent = await getAgent(tx, agentId);
      const intent = (await readSubagentRuns(tx, agentId)).find((row) => row.id === runId);
      if (!agent?.conversationId || !intent) throw new Error("Missing application admission intent");
      const definition = (await tx.doc(SubagentDefinitionDoc, worker.id, null)).value;
      if (!definition) throw new Error("Missing worker definition");
      // A later edit must not replace the admitted selection or instructions.
      await putSubagentDefinition(tx, { ...definition, tools: [], instructions: "Later configuration", updatedAt: 2 });
      return { conversationId: agent.conversationId as ConversationId, intent };
    });
    const scope = { kind: "conversation" as const, conversationId: saved.conversationId };
    const before = {
      tasks: (await session.commit((tx) => tx.scanTasks({}, 10), context)).items.length,
      receipts: (await storage.scanDocuments({ scope, at: "current", kind: "hv.subagent-run" }, 10, undefined, context)).items.length,
      admissions: (await storage.scanDocuments({ scope, at: "current", kind: "hv.worker-admission" }, 10, undefined, context)).items.length,
      applicationTaskId: saved.intent.taskId,
    };
    const first = await session.commit((tx) => admitWorkerTask(tx, saved.conversationId, runner, saved.intent), context);
    const second = await session.commit((tx) => admitWorkerTask(tx, saved.conversationId, runner, saved.intent), context);
    await database.documents(async (tx) => {
      const doc = await tx.doc(SubagentRunDoc, runId, null);
      if (!doc.value) throw new Error("Application run disappeared");
      doc.value.taskId = second;
    });
    const native = await session.commit(async (tx) => ({
      tasks: (await tx.scanTasks({}, 10)).items,
      conversations: (await tx.scanConversations({}, 10)).items.length,
      entries: (await tx.scanEntries({ conversationId: saved.conversationId }, 10)).items.length,
      admission: copyDocumentValue(await tx.doc(WorkerAdmissionDoc, saved.conversationId, runId, null)),
      receipt: copyDocumentValue(await tx.doc(RunReceipt, saved.conversationId, runId, null)),
    }), context);
    const application = await database.documents(async (tx) => ({
      runs: await readSubagentRuns(tx, agentId),
      definition: copyDocumentValue((await tx.doc(SubagentDefinitionDoc, worker.id, null)).value),
      frozenContext: copyDocumentValue((await tx.doc(runContextDocuments, runContextKey(agentId, runId), null)).context),
    }));
    const receipts = (await storage.scanDocuments({ scope, at: "current", kind: "hv.subagent-run" }, 10, undefined, context)).items.length;
    const admissions = (await storage.scanDocuments({ scope, at: "current", kind: "hv.worker-admission" }, 10, undefined, context)).items.length;
    writeSync(1, JSON.stringify({ before, first, second, native, application, receipts, admissions }) + "\n");
  } finally {
    await session.close(context);
    await database.close();
    await release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
