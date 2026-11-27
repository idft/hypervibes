import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, Harness, type TaskId } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SubagentRun } from "../../db/subagent-schema.js";
import { createSubagentExtension } from "../subagent-extension.js";

type Service = Parameters<typeof createSubagentExtension>[0];
type Execution = Parameters<typeof createSubagentExtension>[4];

async function main() {
  const [path, mode] = process.argv.slice(2);
  if (!path || !mode || !["answer", "pending", "recover-answer", "recover-pending"].includes(mode ?? "")) throw new Error("Expected disposable path and fixture mode");
  const recovering = mode.startsWith("recover-");
  const pending = mode.endsWith("pending");
  let now = recovering ? (pending ? 6000 : 20000) : 1000;
  const run = {
    id: "answer-run", agentId: "answer-agent", subagentId: "answer-worker", parentRunId: null,
    task: "Observe without effects", createdAt: 1000, deadlineAt: 11000,
    status: "running", phase: "executing", conversationId: null, result: "", source: "manual",
    config: { name: "Worker", provider: "faux", modelId: "faux-1", tools: [], persistent: false, conversationId: null, thinkingLevel: "", timeoutSeconds: 10, completion: "notify" },
  } as unknown as SubagentRun;
  const finishes: { status: string; result: string }[] = [];
  let reported = 0;
  // Application boundaries are doubles. Admission, child generation, submission
  // settlement, runner checkpoints/signals and passive reporting are real Durable.
  const service: Service = {
    internalRun: async () => run,
    acquireSlot: async () => true,
    started: async (_run, conversationId) => { run.conversationId = conversationId; },
    finish: async (_id, status, result) => { finishes.push({ status, result }); run.status = status; run.result = result; },
    reported: async () => { reported++; },
    thinking: () => "off",
    yieldRun: async () => [], childRuns: async () => [], settleChildren: async () => {}, delivered: async () => {}, stopGroup: async () => {},
    reportWhenReady: async () => { throw new Error("Passive completion must not wake the orchestrator"); },
    listWorkers: async () => [], delegate: async () => { throw new Error("No delegation"); }, listRunEvidence: async () => ({}), readRunEvidence: async () => ({}),
  };
  const execution = { runContext: async () => ({ instructions: "Answer once. Do not use tools." }) } as unknown as Execution;
  const { extension, runner } = createSubagentExtension(service, run.agentId, defineExtension({ name: "no-exchange" }), [], execution);
  const registry = createRegistry(); registry.install(extension);
  const faux = fauxProvider();
  faux.setResponses([pending ? async (_input, options) => {
    await new Promise<void>((resolve) => { options?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
    return fauxAssistantMessage("Must not become an answer");
  } : fauxAssistantMessage("One durable answer")]);
  const models = createModels(); models.setProvider(faux.provider);
  const database = await openNodeSqliteDatabase(path);
  const storage = await SqliteStorage.open(database);
  const harness = await Harness.open(storage, {
    models, registry, now: () => now,
    // No wall-clock timeout can mask a moved deadline. Tests advance the clock
    // explicitly and call resume, as a host alarm does.
    setTimer: () => () => {},
    onReport: (report) => { writeSync(2, `${report.kind}: ${String(report.error)}\n`); },
  }, context);
  try {
    const root = await harness.root(context);
    if (!recovering) {
      const id = await root.commit((tx) => tx.createTask(runner, { runId: run.id }, { ownership: { kind: "conversation" } }), context);
      harness.observeCommits({
        advance(publication) {
          const barrier = pending
            ? publication.changes.find((change) => change.type === "task" && change.value.id === id && change.value.state.status === "sleeping")
            : publication.changes.find((change) => change.type === "submission" && change.value.status === "done");
          if (!barrier) return;
          // observeCommits runs after durable storage, before waits and signal
          // wakeups resolve. A hard kill preserves exactly this crash window.
          writeSync(1, JSON.stringify({ taskId: id, barrier, modelCalls: faux.state.callCount }) + "\n");
          process.kill(process.pid, "SIGKILL");
        },
        end() {},
      });
      harness.resume();
      await new Promise(() => {});
    }
    const tasks = await harness.commit((tx) => tx.scanTasks({ kind: "hv.subagent-runner" }, 10), context);
    const task = tasks.items[0];
    if (!task) throw new Error("Missing recovered runner");
    const before = task.state;
    const submissionsBefore = await storage.scanSubmissions({}, 20, undefined, context);
    if (pending) {
      harness.resume();
      // A Session read is a scheduler barrier; no real time advances here.
      await harness.inspect(context);
      now = 11000;
      harness.resume();
    }
    const settled = await harness.waitForTask(task.id as TaskId<null>, context);
    const snapshot = async () => harness.commit(async (tx) => {
      const conversations = (await tx.scanConversations({}, 20)).items;
      const entries = [];
      for (const conversation of conversations) entries.push(...(await tx.scanEntries({ conversationId: conversation.id }, 100)).items);
      return { entries, runners: (await tx.scanTasks({ kind: "hv.subagent-runner" }, 20)).items };
    }, context);
    const first = { ...await snapshot(), submissions: (await storage.scanSubmissions({}, 20, undefined, context)).items };
    writeSync(1, JSON.stringify({ before, submissionsBefore: submissionsBefore.items, settled: settled.state, finishes, reported, modelCalls: faux.state.callCount, first }) + "\n");
  } finally {
    await harness.close(context);
    await database.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
