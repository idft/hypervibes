import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, defineExtension } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { disposableDatabase } from "../test-config.js";
import type { SubagentRun } from "../db/subagent-schema.js";
import { admitWorkerTask, WorkerAdmissionDoc } from "./worker-admission.js";
import { createSubagentExtension, RunReceipt } from "./subagent-extension.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const { database, close } = await disposableDatabase(); cleanups.push(close);
  const session = createSession(await database.agentStorage("admission-agent"));
  cleanups.push(() => session.close(context));
  const conversation = await session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
  const runner = createSubagentExtension({} as Parameters<typeof createSubagentExtension>[0], "admission-agent", defineExtension({ name: "test" }), [], {} as Parameters<typeof createSubagentExtension>[4]).runner;
  const run = { id: "run-1", agentId: "admission-agent", subagentId: "worker-1", requestId: "manual:request", task: "Observe", config: { name: "Worker" }, status: "queued" } as SubagentRun;
  return { database, session, conversation, runner, run };
}

it("rolls back both native task creation and frozen admission before commit", async () => {
  const f = await fixture();
  await expect(f.session.commit(async (tx) => {
    await admitWorkerTask(tx, f.conversation.id, f.runner, f.run);
    throw new Error("crash before commit");
  }, context)).rejects.toThrow("crash before commit");
  expect(await f.session.commit(async (tx) => (await tx.doc(WorkerAdmissionDoc, f.conversation.id, f.run.id, null)).taskId, context)).toBeNull();
  expect(await f.session.commit(async (tx) => (await tx.doc(RunReceipt, f.conversation.id, f.run.id, null)).taskId, context)).toBeNull();
  const task = await f.session.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, f.run), context);
  expect(await f.session.commit((tx) => tx.task(task as never), context)).toBeDefined();
});

it("recovers a committed native admission without creating another task", async () => {
  const f = await fixture();
  const first = await f.session.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, f.run), context);
  await f.session.close(context); cleanups.pop();
  const reopened = createSession(await f.database.agentStorage("admission-agent"));
  cleanups.push(() => reopened.close(context));
  expect(await reopened.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, f.run), context)).toBe(first);
  expect(await reopened.commit(async (tx) => (await tx.doc(WorkerAdmissionDoc, f.conversation.id, f.run.id, null)).run?.task, context)).toBe("Observe");
  await expect(reopened.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, { ...f.run, task: "Different" }), context)).rejects.toThrow("already used");
});

it("isolates run keys and report-only task admission", async () => {
  const f = await fixture();
  const first = await f.session.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, f.run), context);
  const second = await f.session.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, { ...f.run, id: "run-2", requestId: "second" }), context);
  const report = await f.session.commit((tx) => admitWorkerTask(tx, f.conversation.id, f.runner, f.run, true), context);
  expect(new Set([first, second, report]).size).toBe(3);
});
