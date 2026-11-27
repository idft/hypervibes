import { patchRun, seedUsers } from "./document-test-fixtures.js";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRuntime, type AppRuntime } from "../runtime.js";
import { testConfig } from "../test-config.js";

let runtime: AppRuntime, directory: string, faux: ReturnType<typeof fauxProvider>;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "hv-worker-cancellation-"));
  faux = fauxProvider();
  runtime = await openRuntime();
  await seedUsers(runtime.database, [{ id: "owner", name: "Owner", email: "owner@example.test" }]);
  runtime.start(); await runtime.agents.subagents.tick();
});
afterEach(async () => { vi.restoreAllMocks(); await runtime.close(AbortSignal.abort()); rmSync(directory, { recursive: true, force: true }); });
async function openRuntime() {
  const models = createModels(); models.setProvider(faux.provider);
  return createRuntime(testConfig({ APP_SQLITE_PATH: join(directory, "app.sqlite") }), {
    models, model: { provider: "faux", modelId: "faux-1" }, accountFeedFactory: () => ({ close: async () => {} }),
    journalFeedFactory: () => ({ close: async () => {} }), journalHistoryFetcher: async () => [],
  });
}
it.each([false, true])("recovers current cancellation intent after restart for persistent=%s without replay", async (persistent) => {
  const agent = await runtime.agents.create("owner", "Desk", randomUUID(), `0x${"a".repeat(40)}`);
  const worker = await runtime.agents.subagents.create("owner", agent.id, {
    name: "Worker", description: "Observe", instructions: "Observe evidence", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: [], enabled: true,
    delegatable: true, persistent, schedule: "", delaySeconds: 30, completion: "save", timeoutSeconds: 900,
  }, randomUUID());
  faux.setResponses([async (_input, options) => {
    await new Promise((resolve) => { options?.signal?.addEventListener("abort", resolve, { once: true }); });
    return fauxAssistantMessage("Interrupted");
  }]);
  const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Do not replay", randomUUID());
  await vi.waitFor(async () => expect((await runtime.agents.subagents.internalRun(agent.id, run.id)).status).toBe("running"));
  const before = await runtime.agents.subagents.internalRun(agent.id, run.id);
  // Current stopRun commits this intent before it marks the native task aborted.
  await patchRun(runtime.database, run.id, { phase: "settled" });
  await runtime.close(AbortSignal.abort());
  const calls = faux.state.callCount;
  runtime = await openRuntime();
  const cancelOrders = vi.spyOn(runtime.orders, "cancelAll");
  runtime.start(); await runtime.agents.subagents.tick();
  await vi.waitFor(async () => expect((await runtime.agents.subagents.internalRun(agent.id, run.id)).status).toBe("cancelled"));
  const after = await runtime.agents.subagents.internalRun(agent.id, run.id);
  expect(after).toMatchObject({ taskId: before.taskId, conversationId: before.conversationId, task: "Do not replay" });
  expect((await runtime.agents.subagents.detail("owner", agent.id, worker.id)).runs).toHaveLength(1);
  expect(faux.state.callCount).toBe(calls);
  expect(cancelOrders).not.toHaveBeenCalled();
});
