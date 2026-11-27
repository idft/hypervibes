import type { Message } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putAuthRecord } from "../db/auth-schema.js";
import type { SubagentRow, SubagentRun } from "../db/subagent-schema.js";
import { putSubagentDefinition, putSubagentRun, readWorkerRequests, SubagentDefinitionDoc, SubagentRunDoc, WorkerRequestDoc } from "./subagent-documents.js";
import { createRuntime, type AppRuntime } from "../runtime.js";
import { testConfig } from "../test-config.js";
import { nextCandleRun, subagentInput, type SubagentInput } from "./subagent-input.js";
import { subagentTemplates, templateDraft } from "./subagent-templates.js";
import { configurationToolNames } from "./configuration-contracts.js";
import { documentationToolNames } from "../documentation/contracts.js";
import { defaultWorkerTriggers } from "./worker-triggers.js";

const settings = (patch: Partial<SubagentInput> = {}): SubagentInput => ({ name: "Research", description: "Focused evidence", instructions: "Research the assignment using only available evidence.", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: [], enabled: true, delegatable: true, persistent: false, schedule: "", delaySeconds: 30, completion: "save", timeoutSeconds: 900, ...patch });
describe("subagent definitions, execution and scheduling", () => {
  let directory: string, runtime: AppRuntime, faux: ReturnType<typeof fauxProvider>;
  let models: ReturnType<typeof createModels>;
  const config = () => testConfig({ APP_SQLITE_PATH: join(directory, "app.sqlite") });
  const options = () => ({ models, model: { provider: "faux", modelId: "faux-1" }, accountFeedFactory: () => ({ close: async () => {} }), journalFeedFactory: () => ({ close: async () => {} }), journalHistoryFetcher: async () => [] });
  const createAgent = () => runtime.agents.create("owner", "Trading desk", randomUUID(), `0x${randomUUID().replaceAll("-", "")}12345678`);
  const createWorker = (agentId: string, patch: Partial<SubagentInput> = {}) => runtime.agents.subagents.create("owner", agentId, settings(patch), randomUUID());
  const detail = (agentId: string, id: string) => runtime.agents.subagents.detail("owner", agentId, id);
  const patchDefinition = (id: string, patch: Partial<SubagentRow>) => runtime.database.documents(async (tx) => {
    const row = (await tx.doc(SubagentDefinitionDoc, id, null)).value;
    if (!row) throw new Error(`Missing worker ${id}`);
    await putSubagentDefinition(tx, { ...row, ...patch });
  });
  const patchRun = (id: string, patch: Partial<SubagentRun>) => runtime.database.documents(async (tx) => {
    const row = (await tx.doc(SubagentRunDoc, id, null)).value;
    if (!row) throw new Error(`Missing run ${id}`);
    await putSubagentRun(tx, { ...row, ...patch });
  });
  type RunFixture = Pick<SubagentRun, "id" | "agentId" | "subagentId" | "requestId" | "source" | "task" | "config" | "createdAt"> & Partial<SubagentRun>;
  const insertRuns = (input: RunFixture | RunFixture[]) => runtime.database.documents(async (tx) => {
    for (const row of Array.isArray(input) ? input : [input]) {
      const run: SubagentRun = {
        parentRunId: null, childLabel: null, instrument: null, startHash: null, status: "queued", phase: "queued", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null,
        result: "", finishedAt: null, reportedAt: null, ...row,
      };
      await putSubagentRun(tx, run);
      if (run.status !== "skipped") await runtime.agents.execution.snapshotRunTx(tx, run);
    }
  });
  const completed = async (agentId: string, id: string) => {
    await vi.waitFor(async () => expect((await detail(agentId, id)).runs[0]?.status).toBe("completed"));
    return (await detail(agentId, id)).runs[0]!;
  };
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-subagents-")); faux = fauxProvider(); models = createModels(); models.setProvider(faux.provider);
    runtime = await createRuntime(config(), options());
    await runtime.database.documents(async (tx) => {
      for (const user of [{ id: "owner", name: "Owner", email: "owner@example.test" }, { id: "other", name: "Other", email: "other@example.test" }]) await putAuthRecord(tx, "hvUsers", user);
    });
    runtime.start(); await runtime.agents.subagents.tick();
  });
  afterEach(async () => { vi.restoreAllMocks(); await runtime.close(); rmSync(directory, { recursive: true, force: true }); });

  it("does not read historical run or request payloads on an idle scheduler tick", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id);
    await runtime.database.documents(async (tx) => {
      for (let i = 0; i < 1000; i++) await putSubagentRun(tx, {
        id: `history-${i}`, agentId: agent.id, subagentId: worker.id, requestId: `history-${i}`, source: "manual", task: "History", config: worker,
        parentRunId: null, childLabel: null, instrument: null, startHash: null, status: "completed", phase: "settled", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null,
        result: "Done", createdAt: i, finishedAt: i, reportedAt: i,
      });
    });
    let payloadReads = 0;
    const original = runtime.database.documents.bind(runtime.database);
    const spy = vi.spyOn(runtime.database, "documents").mockImplementation(<T,>(action: (tx: Tx) => T | Promise<T>) => original((tx) => action(new Proxy(tx, { get(target, property) {
      if (property !== "doc") return Reflect.get(target, property);
      return (...args: unknown[]) => { if (args[0] === SubagentRunDoc || args[0] === WorkerRequestDoc) payloadReads++; return Reflect.apply(target.doc, target, args); };
    } }))));
    try { await runtime.agents.subagents.tick(); expect(payloadReads).toBe(0); }
    finally { spy.mockRestore(); }
  });

  it("keeps one assignment clock across model requests and refreshes it for the next run", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id, { tools: ["artifact_create"] });
    const requests: Message[][] = [];
    for (let index = 0; index < 2; index++) {
      faux.setResponses([
        (request) => {
          requests.push(structuredClone(request.messages));
          return fauxAssistantMessage(fauxToolCall("codemode", { code: "text(1 + 1);" }), { stopReason: "toolUse" });
        },
        (request) => {
          requests.push(structuredClone(request.messages));
          return fauxAssistantMessage("Done");
        },
      ]);
      const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Check the last hour", randomUUID());
      await vi.waitFor(async () => expect((await runtime.agents.subagents.internalRun(agent.id, run.id)).status).toBe("completed"));
      const saved = await runtime.agents.subagents.internalRun(agent.id, run.id);
      for (const messages of requests.slice(index * 2)) {
        const clocks = messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes("Host assignment admittedAtMs:"));
        expect(clocks).toHaveLength(1);
        expect(JSON.stringify(clocks[0])).toContain(`Host assignment admittedAtMs: ${saved.createdAt}`);
        expect(messages.some((message) => message.role === "system" && message.sections?.current_time !== undefined)).toBe(false);
        expect(messages.some((message) => message.role === "system" && message.sections?.time_handling?.includes("Use UTC"))).toBe(true);
      }
    }
    expect(requests).toHaveLength(4);
  });

  it("halts active workers and all admission paths without changing worker configuration or replaying queues", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id, { schedule: "15m" });
    const paused = await createWorker(agent.id, { enabled: false });
    faux.setResponses([async (_input, options) => {
      await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }));
      return fauxAssistantMessage("Interrupted worker");
    }]);
    const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Work until stopped", randomUUID());
    await vi.waitFor(async () => expect((await detail(agent.id, worker.id)).runs[0]?.status).toBe("running"));
    await runtime.agents.setEnabled("owner", agent.id, false);
    expect((await runtime.agents.subagents.internalRun(agent.id, run.id)).status).toBe("cancelled");
    const definitions = await runtime.agents.subagents.list("owner", agent.id);
    expect(definitions.find((row) => row.id === worker.id)?.enabled).toBe(true);
    expect(definitions.find((row) => row.id === paused.id)?.enabled).toBe(false);
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "Manual", randomUUID())).rejects.toMatchObject({ status: 409 });
    await expect(runtime.agents.subagents.delegate(agent.id, worker.id, "Delegated", randomUUID())).rejects.toMatchObject({ status: 409 });
    await runtime.agents.subagents.tick(Date.now() + 3600000);
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
    await runtime.close(); runtime = await createRuntime(config(), options()); runtime.start();
    await runtime.agents.subagents.tick();
    expect((await runtime.agents.owned("owner", agent.id)).enabled).toBe(false);
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
    await runtime.agents.setEnabled("owner", agent.id, true);
    faux.setResponses([fauxAssistantMessage("New assignment")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "New explicit run", randomUUID());
    await completed(agent.id, worker.id);
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(2);
  });

  it("creates root tool defaults once and preserves explicit deselections on reopen", async () => {
    const agent = await createAgent();
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    expect(main.tools).toEqual(expect.arrayContaining([...configurationToolNames, ...documentationToolNames, "get_market_snapshot", "get_chart_snapshot", "get_chart_layout", "edit_chart_annotations", "send_notification"]));
    await runtime.agents.subagents.updateTools("owner", agent.id, main.id, ["list_memories"]);
    await runtime.agents.subagents.updateSection("owner", agent.id, main.id, "instructions", { instructions: "Preserve my custom instructions." });
    await runtime.close();
    runtime = await createRuntime(config(), options());
    const restored = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.id === main.id)!;
    expect(restored.tools).toEqual(["list_memories", ...configurationToolNames]);
    expect(restored.instructions).toBe("Preserve my custom instructions.");
    expect(restored.modelId).toBe(main.modelId);
    expect(faux.state.callCount).toBe(0);
  });

  it("lists enabled, paused and non-delegatable workers without exposing archived workers or other agents", async () => {
    const agent = await createAgent();
    const enabled = await createWorker(agent.id);
    const paused = await createWorker(agent.id, { enabled: false });
    const unavailable = await createWorker(agent.id, { delegatable: false });
    const archived = await createWorker(agent.id);
    await runtime.agents.subagents.archive("owner", agent.id, archived.id);
    const other = await createAgent();
    await createWorker(other.id);
    expect(await runtime.agents.subagents.listWorkers(agent.id)).toEqual(
      [enabled, paused, unavailable].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(({ id, name, description, tools, enabled, delegatable }) => ({ id, name, description, tools, enabled, delegatable })),
    );
    for (const worker of [paused, unavailable, archived]) {
      await expect(runtime.agents.subagents.delegate(agent.id, worker.id, "Not available", randomUUID())).rejects.toMatchObject({ status: 409 });
    }
    expect(faux.state.callCount).toBe(0);
  });

  it("summarizes only active workers and their latest bounded result for the dashboard", async () => {
    const agent = await createAgent();
    expect(await runtime.agents.subagents.dashboard("owner", agent.id)).toEqual([]);
    const worker = await createWorker(agent.id, { enabled: false });
    const unused = await createWorker(agent.id, { name: "Unused" });
    const archived = await createWorker(agent.id, { name: "Archived" });
    // Creation can occur within the same millisecond; set distinct timestamps
    // so this test does not depend on the random ID tie-breaker.
    await patchDefinition(worker.id, { createdAt: 100 });
    await patchDefinition(unused.id, { createdAt: 200 });
    await runtime.agents.subagents.archive("owner", agent.id, archived.id);
    await insertRuns(Array.from({ length: 7 }, (_, index) => ({
      id: `dashboard-run-${index}`, agentId: agent.id, subagentId: worker.id, requestId: randomUUID(),
      source: "manual" as const, task: "Private task", config: worker, status: "completed" as const,
      result: `${index}${"x".repeat(500)}`, createdAt: index,
    })));
    const summaries = await runtime.agents.subagents.dashboard("owner", agent.id);
    expect(summaries.map((row) => row.id)).toEqual([worker.id, unused.id]);
    expect(summaries[0]?.enabled).toBe(false);
    expect(summaries[0]?.runs.map((run) => run.id)).toEqual(["dashboard-run-6"]);
    expect(summaries[0]?.runs.every((run) => run.result.length === 240 && !("config" in run) && !("task" in run))).toBe(true);
    expect(summaries[1]?.runs).toEqual([]);
    for (const status of ["queued", "running"] as const) {
      await insertRuns({
        id: `dashboard-${status}`, agentId: agent.id, subagentId: worker.id, requestId: randomUUID(),
        source: "manual", task: "New assignment", config: worker, status, result: "", createdAt: status === "queued" ? 7 : 8,
      });
      const active = await runtime.agents.subagents.dashboard("owner", agent.id);
      expect(active[0]?.runs.map((run) => run.id)).toEqual([`dashboard-${status}`, status === "queued" ? "dashboard-run-6" : "dashboard-queued"]);
      if (status === "queued") await patchRun("dashboard-queued", { status: "completed" });
    }
    await patchRun("dashboard-running", { status: "completed", result: "New summary" });
    const completed = await runtime.agents.subagents.dashboard("owner", agent.id);
    expect(completed[0]?.runs.map((run) => [run.id, run.result])).toEqual([["dashboard-running", "New summary"]]);
    await expect(runtime.agents.subagents.dashboard("other", agent.id)).rejects.toMatchObject({ status: 404 });
  });

  it("orders dashboard workers by creation time and then ID for ties", async () => {
    const agent = await createAgent();
    const workers = await Promise.all([createWorker(agent.id), createWorker(agent.id), createWorker(agent.id)]);
    const byId = [...workers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    // Put the largest ID first by time; the remaining workers share a timestamp.
    await patchDefinition(byId[2]!.id, { createdAt: 100 });
    for (const worker of byId.slice(0, 2)) {
      await patchDefinition(worker.id, { createdAt: 200 });
    }
    expect((await runtime.agents.subagents.dashboard("owner", agent.id)).map((row) => row.id))
      .toEqual([byId[2]!.id, byId[0]!.id, byId[1]!.id]);
  });

  it("unarchives workers paused, preserves history and settings, and safely retries", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id, { schedule: "15m", persistent: true });
    faux.setResponses([fauxAssistantMessage("Preserved result")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Research once", randomUUID());
    await completed(agent.id, worker.id);
    const before = await detail(agent.id, worker.id);
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    const restored = await runtime.agents.subagents.unarchive("owner", agent.id, worker.id);
    expect(restored).toEqual({ ...before.definition, archived: false, enabled: false, nextRunAt: null, updatedAt: expect.any(Number) });
    expect((await detail(agent.id, worker.id)).runs).toEqual(before.runs);
    expect(await runtime.agents.subagents.listWorkers(agent.id)).toEqual([expect.objectContaining({ id: worker.id, enabled: false, delegatable: true })]);
    await runtime.agents.subagents.tick();
    expect((await detail(agent.id, worker.id)).runs).toEqual(before.runs);
    expect(await runtime.agents.subagents.unarchive("owner", agent.id, worker.id)).toEqual(restored);
    const enabled = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: true });
    expect(enabled.nextRunAt).not.toBeNull();
    expect(await runtime.agents.subagents.unarchive("owner", agent.id, worker.id)).toEqual(enabled);
  });
  it("restricts unarchiving to owned workers", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id);
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.unarchive("other", agent.id, worker.id)).rejects.toMatchObject({ status: 404 });
    const otherAgent = await createAgent();
    await expect(runtime.agents.subagents.unarchive("owner", otherAgent.id, worker.id)).rejects.toMatchObject({ status: 404 });
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    await expect(runtime.agents.subagents.unarchive("owner", agent.id, main.id)).rejects.toMatchObject({ status: 409 });
    expect((await detail(agent.id, worker.id)).definition.archived).toBe(true);
  });
  it("creates paused workers from every bundled template with persisted origin and safe retries", async () => {
    const agent = await createAgent();
    for (const template of subagentTemplates) {
      const draft = templateDraft(template.id, { provider: "faux", modelId: "faux-1", thinkingLevel: "" });
      const requestId = randomUUID();
      const worker = await runtime.agents.subagents.create("owner", agent.id, draft, requestId, template.id);
      expect(worker.enabled).toBe(false);
      expect(worker.templateOrigin).toMatchObject({ id: template.id, version: template.version, hash: expect.any(String) });
      expect((await detail(agent.id, worker.id)).definition).toEqual(worker);
      await expect(runtime.agents.subagents.create("owner", agent.id, draft, requestId, template.id)).resolves.toEqual(worker);
    }
  });

  it("allows one manual run while paused without enabling scheduling or delegation", async () => {
    const agent = await createAgent();
    const worker = await createWorker(agent.id, { enabled: false, schedule: "15m" });
    await runtime.agents.subagents.tick();
    expect((await detail(agent.id, worker.id)).runs).toEqual([]);
    expect(await runtime.agents.subagents.listWorkers(agent.id)).toEqual([expect.objectContaining({ id: worker.id, enabled: false, delegatable: true })]);
    await expect(runtime.agents.subagents.delegate(agent.id, worker.id, "Automatic assignment", randomUUID())).rejects.toMatchObject({ status: 409 });

    faux.setResponses([fauxAssistantMessage("Manual assignment complete")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Run once", randomUUID());
    const run = await completed(agent.id, worker.id);
    expect(run.source).toBe("manual");
    expect(run.result).toContain("Manual assignment complete");
    expect((await detail(agent.id, worker.id)).definition).toMatchObject({ enabled: false, nextRunAt: null });
    await runtime.agents.subagents.tick();
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);

    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "Run archived worker", randomUUID())).rejects.toMatchObject({ status: 409 });
  });

  it("seeds the existing protected root first without model calls; persists editable instructions/tools/model", async () => {
    const agent = await createAgent(); const worker = await createWorker(agent.id);
    const list = await runtime.agents.subagents.list("owner", agent.id);
    expect(list.map((row) => row.kind)).toEqual(["orchestrator", "worker"]);
    const main = list[0]!; expect(main.conversationId).toBe(agent.conversationId); expect(main.tools).toContain("submit_orders");
    await expect(runtime.agents.subagents.archive("owner", agent.id, main.id)).rejects.toMatchObject({ status: 409 });
    await expect(runtime.agents.subagents.update("owner", agent.id, main.id, { ...main, enabled: false })).rejects.toThrow("cannot");
    await runtime.agents.subagents.update("owner", agent.id, main.id, { ...main, instructions: "Custom coordinator", tools: ["get_account"] });
    await runtime.close(); runtime = await createRuntime(config(), options());
    const restored = await detail(agent.id, main.id);
    expect(restored.definition.instructions).toBe("Custom coordinator"); expect(restored.definition.tools).toEqual(["get_account", ...configurationToolNames]);
    expect((await detail(agent.id, worker.id)).runs).toEqual([]); expect(faux.state.callCount).toBe(0);
  });

  it("enables Code Mode only when selected and shares artifacts across sibling workers", async () => {
    const agent = await createAgent();
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    expect(main.tools).not.toContain("codemode");
    const writer = await createWorker(agent.id, { tools: ["codemode", "artifact_create"] });
    faux.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code: "text(await tools.artifact_create({title:'Shared report',mediaType:'text/markdown',content:'# Research'}));" }), { stopReason: "toolUse" }), fauxAssistantMessage("Saved report")]);
    await runtime.agents.subagents.run("owner", agent.id, writer.id, "Save a report", randomUUID());
    const written = await completed(agent.id, writer.id);
    const artifact = (await runtime.agents.research.artifacts.list(agent.id)).items[0]!;
    expect(artifact.title).toBe("Shared report"); expect(artifact.conversationId).toBe(written.conversationId);
    const detail = await runtime.agents.subagents.runDetail("owner", agent.id, writer.id, written.id);
    expect(detail.tools).toContainEqual(expect.objectContaining({ name: "↳ artifact_create", status: "ok" }));
    const reader = await createWorker(agent.id, { tools: ["codemode", "artifact_read"] });
    faux.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code: `text((await tools.artifact_read({id:${JSON.stringify(artifact.id)}})).content);` }), { stopReason: "toolUse" }), fauxAssistantMessage("Read sibling report")]);
    await runtime.agents.subagents.run("owner", agent.id, reader.id, "Read the report", randomUUID());
    const read = await completed(agent.id, reader.id);
    const transcript = await runtime.agents.subagents.runDetail("owner", agent.id, reader.id, read.id);
    expect(JSON.stringify(transcript.entries)).toContain("# Research");
    expect(transcript.tools).toContainEqual(expect.objectContaining({ name: "↳ artifact_read", status: "ok" }));
  });

  it("selects indicators independently of research and Code Mode", async () => {
    const opened = vi.spyOn(Harness, "open");
    const agent = await createAgent();
    const harness = await opened.mock.results[0]!.value as Harness;
    const main = await harness.root(context);
    expect((await main.agent(context)).extensions.map((extension) => extension.name)).not.toContain("indicators");
    expect((await main.agent(context)).tools.some((tool) => tool.name === "codemode")).toBe(false);
    const candles = Array.from({ length: 80 }, (_, i) => ({ time: i * 3600, open: i + 10, high: i + 12, low: i + 9, close: i + 11, volume: 20 }));
    vi.spyOn(runtime.hyperliquid.charts, "researchHistory").mockResolvedValue({ coin: "BTC", interval: "1h", start: 0, end: 80 * 3600000, pageEnd: 80 * 3600000, candles, nextStart: null, coverage: { complete: true, returned: 80, expected: 80, closedOnly: true, sourceLimit: "fixture" } });
    const worker = await createWorker(agent.id, { tools: ["indicator_run"] });
    faux.setResponses([fauxAssistantMessage(fauxToolCall("indicator_run", { indicatorId: "builtin:macd", coin: "BTC", interval: "1h", start: 0, end: 288000000, inputs: { fastPeriod: 8, slowPeriod: 21, signalPeriod: 5 } }), { stopReason: "toolUse" }), fauxAssistantMessage("MACD complete")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Calculate MACD 8/21/5", randomUUID());
    const run = await completed(agent.id, worker.id);
    const child = await harness.conversation(run.conversationId! as ConversationId, context);
    const resolved = await child!.agent(context);
    expect(resolved.extensions.map((extension) => extension.name)).toEqual(["assignment-time-guidance", "hyperliquid", "indicators"]);
    expect(resolved.tools.map((tool) => tool.name)).toEqual(["indicator_run"]);
    const transcript = await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, run.id);
    expect(transcript.tools).toContainEqual(expect.objectContaining({ name: "indicator_run", status: "done" }));
    const system = JSON.stringify(transcript.entries.filter((entry) => entry.kind === "pi.system"));
    expect(system).toContain("Only closed contiguous candles");
    expect(system).toContain("Defaults live in input.* source");
    const definition = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    await runtime.agents.subagents.updateTools("owner", agent.id, definition.id, ["indicator_get"]);
    const rootAgent = await main.agent(context);
    expect(rootAgent.extensions.map((extension) => extension.name)).toEqual(["time-guidance", "hyperliquid", "subagents", "agent-configuration", "indicators", "orchestrator-insights"]);
    expect(rootAgent.tools.map((tool) => tool.name)).toEqual([...configurationToolNames, "indicator_get"]);
  });

  it("rejects cross-user and cross-Agent access, unknown tools, recursive delegation and malformed schedules", async () => {
    const agent = await createAgent(), other = await createAgent(), worker = await createWorker(agent.id);
    await expect(runtime.agents.subagents.detail("other", agent.id, worker.id)).rejects.toMatchObject({ status: 404 });
    await expect(detail(other.id, worker.id)).rejects.toMatchObject({ status: 404 });
    for (const input of [settings({ tools: ["bash"] }), settings({ tools: ["research_ta"] }), settings({ tools: ["invented_run_tool"] }), settings({ schedule: "bad" }), settings({ timeoutSeconds: 0 }), { ...settings(), enabled: "true" }]) expect(() => subagentInput(input)).toThrow();
    await expect(runtime.agents.subagents.run("other", agent.id, worker.id, "Do work", randomUUID())).rejects.toMatchObject({ status: 404 });
  });

  it("saves tools independently while preserving other settings and schedule state", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1d", persistent: true });
    const nextRunAt = Date.now() + 100000000;
    await patchDefinition(worker.id, { nextRunAt });
    const updated = await runtime.agents.subagents.updateTools("owner", agent.id, worker.id, ["get_account"]);
    expect(updated).toEqual({ ...worker, tools: ["get_account"], nextRunAt, updatedAt: updated.updatedAt });
    await expect(runtime.agents.subagents.updateTools("other", agent.id, worker.id, [])).rejects.toMatchObject({ status: 404 });
    expect((await runtime.agents.subagents.updateTools("owner", agent.id, worker.id, ["list_subagents", "delegate_subagent"])).tools).toEqual(["list_subagents", "delegate_subagent"]);
    await expect(runtime.agents.subagents.updateTools("owner", agent.id, worker.id, ["get_account", "get_account"])).rejects.toThrow("supported tools");
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.updateTools("owner", agent.id, worker.id, [])).rejects.toMatchObject({ status: 409 });
  });

  it("saves identity independently without changing tools, context or schedule state", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1d", persistent: true, tools: ["get_account"] });
    const nextRunAt = Date.now() + 100000000;
    await patchDefinition(worker.id, { nextRunAt });
    const updated = await runtime.agents.subagents.updateIdentity("owner", agent.id, worker.id, " Updated name ", " Updated description ");
    expect(updated).toEqual({ ...worker, name: "Updated name", description: "Updated description", nextRunAt, updatedAt: updated.updatedAt });
    await expect(runtime.agents.subagents.updateIdentity("other", agent.id, worker.id, "Name", "")).rejects.toMatchObject({ status: 404 });
    const other = await createAgent();
    await expect(runtime.agents.subagents.updateIdentity("owner", other.id, worker.id, "Name", "")).rejects.toMatchObject({ status: 404 });
    await expect(runtime.agents.subagents.updateIdentity("owner", agent.id, worker.id, " ", "")).rejects.toThrow("Name");
    await expect(runtime.agents.subagents.updateIdentity("owner", agent.id, worker.id, "Name", "x".repeat(501))).rejects.toThrow("description");
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.updateIdentity("owner", agent.id, worker.id, "Name", "")).rejects.toMatchObject({ status: 409 });
  });

  it("updates assignment settings independently and maintains scheduling and context boundaries", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1d", persistent: true, tools: ["get_account"] });
    const nextRunAt = Date.now() + 100000000;
    await patchDefinition(worker.id, { nextRunAt, conversationId: 12345 });
    const settings = { delegatable: false, persistent: true, timeoutSeconds: 600 };
    const updated = await runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, { ...settings, name: "Do not change", tools: [] });
    expect(updated).toEqual({ ...worker, ...settings, nextRunAt, conversationId: 12345, updatedAt: updated.updatedAt });
    const fresh = await runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, { ...settings, enabled: false, persistent: false });
    expect(fresh.enabled).toBe(true); expect(fresh.nextRunAt).toBe(nextRunAt); expect(fresh.conversationId).toBeNull();
    const persistent = await runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, settings);
    expect(persistent.nextRunAt).toBe(nextRunAt); expect(persistent.conversationId).toBeNull();
    await expect(runtime.agents.subagents.updateAssignments("other", agent.id, worker.id, settings)).rejects.toMatchObject({ status: 404 });
    const other = await createAgent();
    await expect(runtime.agents.subagents.updateAssignments("owner", other.id, worker.id, settings)).rejects.toMatchObject({ status: 404 });
    for (const data of [null, {}, { ...settings, delegatable: "true" }, { ...settings, persistent: 1 }, { ...settings, timeoutSeconds: 29 }, { ...settings, timeoutSeconds: 3601 }, { ...settings, timeoutSeconds: 30.5 }]) {
      await expect(runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, data)).rejects.toThrow();
    }
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    await expect(runtime.agents.subagents.updateAssignments("owner", agent.id, main.id, settings)).rejects.toMatchObject({ status: 409 });
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, settings)).rejects.toMatchObject({ status: 409 });
  });

  it("toggles enabled status independently, preserving context and recalculating scheduled runs", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1d", persistent: true, tools: ["get_account"] });
    const nextRunAt = Date.now() + 100000000;
    await patchDefinition(worker.id, { nextRunAt, conversationId: 12345 });
    const unchanged = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: true });
    expect(unchanged.nextRunAt).toBe(nextRunAt);
    const paused = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: false, instructions: "Ignored", persistent: false });
    expect(paused).toEqual({ ...worker, enabled: false, nextRunAt: null, conversationId: 12345, updatedAt: paused.updatedAt });
    expect(await runtime.agents.subagents.listWorkers(agent.id)).toEqual([expect.objectContaining({ id: worker.id, enabled: false, delegatable: true })]);
    const assignmentUpdate = await runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, { delegatable: true, persistent: true, timeoutSeconds: 600, enabled: true });
    expect(assignmentUpdate.enabled).toBe(false); expect(assignmentUpdate.nextRunAt).toBeNull();
    const enabled = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: true });
    expect(enabled.nextRunAt).toBe(nextCandleRun(enabled.updatedAt, worker.schedule, worker.delaySeconds));
    expect(enabled.conversationId).toBe(12345); expect(enabled.timeoutSeconds).toBe(600);
    for (const value of ["true", 1, null, undefined]) await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: value })).rejects.toThrow("enabled");
    await expect(runtime.agents.subagents.updateSection("other", agent.id, worker.id, "enabled", { enabled: false })).rejects.toMatchObject({ status: 404 });
    const other = await createAgent();
    await expect(runtime.agents.subagents.updateSection("owner", other.id, worker.id, "enabled", { enabled: false })).rejects.toMatchObject({ status: 404 });
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, main.id, "enabled", { enabled: false })).rejects.toMatchObject({ status: 409 });
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: true })).rejects.toMatchObject({ status: 409 });
  });

  it("saves instructions, model and schedule sections without overwriting other settings", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1d", persistent: true, tools: ["get_account"] });
    const nextRunAt = Date.now() + 100000000;
    await patchDefinition(worker.id, { nextRunAt, conversationId: 12345 });
    const instructions = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "instructions", { instructions: " New instructions ", name: "Ignored", tools: [] });
    expect(instructions).toEqual({ ...worker, instructions: "New instructions", nextRunAt, conversationId: 12345, updatedAt: instructions.updatedAt });
    const model = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "model", { provider: worker.provider, modelId: worker.modelId, thinkingLevel: "" });
    expect(model).toEqual({ ...instructions, updatedAt: model.updatedAt });
    const scheduled = await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "schedule", { schedule: "1h", delaySeconds: 10, completion: "notify" });
    expect(scheduled).toEqual({ ...model, schedule: "1h", delaySeconds: 10, completion: "notify", nextRunAt: nextCandleRun(scheduled.updatedAt, "1h", 10), updatedAt: scheduled.updatedAt });
    expect((await runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "schedule", { schedule: "", delaySeconds: 10, completion: "save" })).nextRunAt).toBeNull();
    for (const [section, settings] of [
      ["unknown", {}], ["instructions", { instructions: " " }], ["instructions", { instructions: "x".repeat(32001) }],
      ["model", { provider: "missing", modelId: "missing", thinkingLevel: "" }], ["model", { ...worker, thinkingLevel: "invalid" }],
      ["schedule", { schedule: "1m", delaySeconds: 60, completion: "save" }], ["schedule", { schedule: "bad", delaySeconds: 0, completion: "save" }],
    ] as const) await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, section, settings)).rejects.toThrow();
    await expect(runtime.agents.subagents.updateSection("other", agent.id, worker.id, "instructions", { instructions: "Denied" })).rejects.toMatchObject({ status: 404 });
    const other = await createAgent();
    await expect(runtime.agents.subagents.updateSection("owner", other.id, worker.id, "instructions", { instructions: "Denied" })).rejects.toMatchObject({ status: 404 });
    const main = (await runtime.agents.subagents.list("owner", agent.id)).find((row) => row.kind === "orchestrator")!;
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, main.id, "schedule", { schedule: "", delaySeconds: 0, completion: "save" })).rejects.toMatchObject({ status: 409 });
    const mainInstructions = await runtime.agents.subagents.updateSection("owner", agent.id, main.id, "instructions", { instructions: "Coordinate carefully" });
    expect(mainInstructions.instructions).toBe("Coordinate carefully"); expect(mainInstructions.tools).toEqual(main.tools);
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "instructions", { instructions: "Denied" })).rejects.toMatchObject({ status: 409 });
  });

  it("pushes scheduled skips and scheduler errors, and releases history subscriptions on abort", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1h" });
    const source = new AbortController(), publish = vi.fn();
    const watching = runtime.agents.subagents.watchHistory("owner", agent.id, worker.id, 1, source.signal, publish);
    try {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      runtime.agents.subagents.schedulerError = "Scheduler unavailable";
      await vi.waitFor(() => expect(publish.mock.lastCall?.[0].schedulerError).toBe("Scheduler unavailable"));
      const now = Date.now();
      await patchDefinition(worker.id, { nextRunAt: now - 120000 });
      await runtime.agents.subagents.tick(now);
      await vi.waitFor(() => {
        expect(publish.mock.lastCall?.[0].runs[0]).toMatchObject({ source: "schedule", status: "skipped" });
        expect(publish.mock.lastCall?.[0].schedulerError).toBeNull();
      });
      expect(faux.state.callCount).toBe(0);
    } finally { source.abort(); await watching; }
    const calls = publish.mock.calls.length;
    runtime.agents.subagents.schedulerError = "After disconnect";
    expect(publish).toHaveBeenCalledTimes(calls);
  });

  it("streams live run-detail snapshots until the subscription aborts", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id);
    faux.setResponses([fauxAssistantMessage("Live worker answer")]);
    const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Live task", randomUUID());
    const source = new AbortController(), publish = vi.fn();
    const watching = runtime.agents.subagents.watchRun("owner", agent.id, worker.id, run.id, source.signal, publish);
    try {
      await vi.waitFor(() => expect(publish).toHaveBeenCalled());
      expect(publish.mock.lastCall?.[0].run.id).toBe(run.id);
      await completed(agent.id, worker.id);
      await vi.waitFor(() => expect(publish.mock.lastCall?.[0].run.status).toBe("completed"));
      expect(publish.mock.lastCall?.[0].run.result).toBe("Live worker answer");
      expect(JSON.stringify(publish.mock.lastCall?.[0].entries)).toContain("Live task");
      expect(JSON.stringify(publish.mock.lastCall?.[0].entries)).toContain("Live worker answer");
    } finally { source.abort(); await watching; }
    const calls = publish.mock.calls.length;
    await runtime.agents.subagents.tick();
    expect(publish).toHaveBeenCalledTimes(calls);
    const otherWorker = await createWorker(agent.id);
    await expect(runtime.agents.subagents.watchRun("other", agent.id, worker.id, run.id, source.signal, publish)).rejects.toMatchObject({ status: 404 });
    await expect(runtime.agents.subagents.watchRun("owner", agent.id, otherWorker.id, run.id, source.signal, publish)).rejects.toMatchObject({ status: 404 });
    await expect(runtime.agents.subagents.watchRun("owner", agent.id, worker.id, "missing", source.signal, publish)).rejects.toMatchObject({ status: 404 });
  });

  it("paginates history in stable newest-first pages without large result payloads", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id);
    expect((await runtime.agents.subagents.history("owner", agent.id, worker.id)).pagination).toEqual({ page: 1, pages: 1, pageSize: 50, total: 0 });
    await insertRuns(Array.from({ length: 105 }, (_, index) => ({ id: `history-${String(index).padStart(3, "0")}`, agentId: agent.id, subagentId: worker.id, requestId: `history:${index}`, source: "schedule" as const, task: "x".repeat(16000), config: worker, status: "skipped" as const, result: "Large result must not be included", createdAt: 1, reportedAt: 1 })));
    const pages = await Promise.all([1, 2, 3].map((page) => runtime.agents.subagents.history("owner", agent.id, worker.id, page)));
    expect(pages.map((page) => page.runs.length)).toEqual([50, 50, 5]);
    expect(pages.map((page) => page.pagination.page)).toEqual([1, 2, 3]);
    expect(pages[0]!.pagination).toEqual({ page: 1, pages: 3, total: 105, pageSize: 50 });
    const ids = pages.flatMap((page) => page.runs.map((run) => run.id));
    expect(new Set(ids).size).toBe(105);
    expect(pages[0]!.runs[0]!.task).toHaveLength(512);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(Object.keys(pages[0]!.runs[0]!).sort()).toEqual(["id", "subagentId", "source", "task", "status", "createdAt", "parentRunId", "childLabel", "instrument", "phase", "deadlineAt", "deliveredAt"].sort());
    expect((await runtime.agents.subagents.history("owner", agent.id, worker.id, 999)).pagination.page).toBe(3);
    for (const page of [0, -1, 1.5, NaN, Infinity]) await expect(runtime.agents.subagents.history("owner", agent.id, worker.id, page)).rejects.toMatchObject({ status: 400 });
    await expect(runtime.agents.subagents.history("other", agent.id, worker.id)).rejects.toMatchObject({ status: 404 });
    const other = await createAgent();
    await expect(runtime.agents.subagents.history("owner", other.id, worker.id)).rejects.toMatchObject({ status: 404 });
    expect((await detail(agent.id, worker.id)).pagination.total).toBe(105);
  });

  it("runs fresh scoped conversations, saves full results and deduplicates assignment retries", async () => {
    const opened = vi.spyOn(Harness, "open"); const agent = await createAgent(), worker = await createWorker(agent.id, { tools: ["get_account"] });
    const harness = await opened.mock.results[0]!.value as Harness;
    const request = randomUUID(); faux.setResponses([fauxAssistantMessage("Research evidence"), fauxAssistantMessage("Second assignment")]);
    const [one, again] = await Promise.all([runtime.agents.subagents.run("owner", agent.id, worker.id, "First task", request), runtime.agents.subagents.run("owner", agent.id, worker.id, "First task", request)]);
    expect(one.id).toBe(again.id);
    const first = await completed(agent.id, worker.id); expect(first.result).toBe("Research evidence");
    const child = await harness.conversation(first.conversationId! as never, context); const resolved = await child!.agent(context);
    expect(resolved.tools.map((tool) => tool.name)).toEqual(["get_account"]); expect(resolved.extensions.map((extension) => extension.name)).toEqual(["assignment-time-guidance", "hyperliquid"]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Second task", randomUUID());
    const second = await completed(agent.id, worker.id); expect(second.result).toBe("Second assignment"); expect(second.conversationId).not.toBe(first.conversationId);
    expect((await runtime.agents.chat("owner", agent.id)).messages).toEqual([]);
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "Changed task", request)).rejects.toMatchObject({ status: 409 });
  });

  it("optionally reuses a persistent worker conversation", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { persistent: true });
    faux.setResponses([fauxAssistantMessage("Remember this"), (request) => { expect(JSON.stringify(request.messages)).toContain("Remember this"); return fauxAssistantMessage("I remember"); }]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "First", randomUUID()); const first = await completed(agent.id, worker.id);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Second", randomUUID()); const second = await completed(agent.id, worker.id);
    expect(second.conversationId).toBe(first.conversationId); expect(second.result).toBe("I remember");
    const firstDetail = await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, first.id);
    expect(firstDetail.prior).toEqual([]);
    expect(JSON.stringify(firstDetail.entries)).toContain("Remember this");
    expect(JSON.stringify(firstDetail.entries)).not.toContain("I remember");
    const secondDetail = await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, second.id);
    expect(JSON.stringify(secondDetail.prior)).toContain("Remember this");
    expect(JSON.stringify(secondDetail.entries)).toContain("I remember");
    expect(JSON.stringify(secondDetail.entries)).not.toContain("Remember this");
    await runtime.close(); runtime = await createRuntime(config(), options());
    expect((await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, first.id)).entries).toEqual(firstDetail.entries);
  });

  it("returns complete transcripts across pages, preserves tool calls/results and enforces ownership", async () => {
    const opened = vi.spyOn(Harness, "open");
    const agent = await createAgent(), worker = await createWorker(agent.id);
    faux.setResponses([fauxAssistantMessage(fauxToolCall("unavailable_tool", { evidence: "test" }), { stopReason: "toolUse" }), fauxAssistantMessage("x".repeat(65000))]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Find evidence", randomUUID());
    const run = await completed(agent.id, worker.id);
    expect(run.result).toHaveLength(65000);
    const harness = await opened.mock.results[0]!.value as Harness;
    const child = (await harness.conversation(run.conversationId! as never, context))!;
    await child.commit(async (tx) => {
      for (let i = 0; i < 205; i++) await tx.appendEntry(child.id, { kind: "test.evidence", data: { index: i } });
    }, context);
    const result = await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, run.id);
    expect(result.entries.filter((entry) => entry.kind === "test.evidence")).toHaveLength(205);
    expect(result.entries.flatMap((entry) => entry.model ?? []).some((message) => message.role === "toolResult")).toBe(true);
    expect(JSON.stringify(result.entries)).toContain("unavailable_tool");
    expect(result.run.config.instructions).toBe(worker.instructions);
    const otherWorker = await createWorker(agent.id), otherAgent = await createAgent();
    for (const [user, agentId, id, runId] of [["other", agent.id, worker.id, run.id], ["owner", otherAgent.id, worker.id, run.id], ["owner", agent.id, otherWorker.id, run.id], ["owner", agent.id, worker.id, "missing"]]) {
      await expect(runtime.agents.subagents.runDetail(user!, agentId!, id!, runId!)).rejects.toMatchObject({ status: 404 });
    }
  });

  it("delivers notification-only results visibly without waking the orchestrator, once across restart", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { completion: "notify" });
    faux.setResponses([fauxAssistantMessage("Notification evidence")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Research", randomUUID());
    await vi.waitFor(async () => expect((await runtime.agents.chat("owner", agent.id)).messages.filter((message) => message.text.includes("Notification evidence"))).toHaveLength(1));
    expect(faux.state.callCount).toBe(1);
    await runtime.close(); runtime = await createRuntime(config(), options()); runtime.start();
    expect((await runtime.agents.chat("owner", agent.id)).messages.filter((message) => message.text.includes("Notification evidence"))).toHaveLength(1);
    expect(faux.state.callCount).toBe(1);
  });

  it("lets the orchestrator delegate in the background and always receive the result", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { completion: "save" });
    faux.setResponses(Array.from({ length: 8 }, () => (request) => {
      const text = JSON.stringify(request.messages);
      if (text.includes("You are the HyperVibes worker")) return fauxAssistantMessage("Delegated research result");
      if (text.includes("[Subagent Research;")) return fauxAssistantMessage("I have the research result");
      if (request.messages.some((message) => message.role === "toolResult")) return fauxAssistantMessage("Research is working in the background");
      return fauxAssistantMessage(fauxToolCall("delegate_subagent", { subagent_id: worker.id, task: "Find evidence" }), { stopReason: "toolUse" });
    }));
    await runtime.agents.send("owner", agent.id, "Ask Research for evidence", randomUUID());
    await vi.waitFor(async () => expect((await runtime.agents.chat("owner", agent.id)).messages.some((message) => message.text === "I have the research result")).toBe(true));
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
    expect((await detail(agent.id, worker.id)).runs[0]).toMatchObject({ source: "delegation", status: "completed", result: "Delegated research result" });
    const disabled = await runtime.agents.subagents.update("owner", agent.id, worker.id, { ...worker, delegatable: false });
    expect(await runtime.agents.subagents.listWorkers(agent.id)).toEqual([expect.objectContaining({ id: worker.id, enabled: true, delegatable: false })]);
    await expect(runtime.agents.subagents.delegate(agent.id, disabled.id, "No", "delegate:99999")).rejects.toMatchObject({ status: 409 });
  });

  it("prevents overlapping assignments and edits; stopping main response leaves background work alone", async () => {
    faux = fauxProvider({ tokensPerSecond: 1 }); models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("This worker response stays running long enough to stop explicitly.")]);
    const agent = await createAgent(), worker = await createWorker(agent.id);
    const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Long task", randomUUID());
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "Other task", randomUUID())).rejects.toMatchObject({ status: 409 });
    await expect(runtime.agents.subagents.update("owner", agent.id, worker.id, worker)).rejects.toMatchObject({ status: 409 });
    await expect(runtime.agents.subagents.updateAssignments("owner", agent.id, worker.id, { enabled: true, delegatable: true, persistent: false, timeoutSeconds: 600 })).rejects.toMatchObject({ status: 409 });
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "instructions", { instructions: "Use these instructions for the next assignment" })).resolves.toMatchObject({ instructions: "Use these instructions for the next assignment" });
    await expect(runtime.agents.subagents.updateSection("owner", agent.id, worker.id, "enabled", { enabled: false })).resolves.toMatchObject({ enabled: false });
    await expect(runtime.agents.subagents.archive("owner", agent.id, worker.id)).rejects.toMatchObject({ status: 409 });
    await runtime.agents.stop("owner", agent.id);
    expect((await detail(agent.id, worker.id)).runs[0]?.status).toBe("running");
    await runtime.agents.subagents.stop("owner", agent.id, run.id);
    expect((await detail(agent.id, worker.id)).runs[0]?.status).toBe("cancelled");
    await runtime.agents.subagents.archive("owner", agent.id, worker.id);
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "No", randomUUID())).rejects.toMatchObject({ status: 409 });
  }, 15000);

  it.each([
    { status: "queued", persistent: false }, { status: "running", persistent: false },
    { status: "queued", persistent: true }, { status: "running", persistent: true },
  ] as const)("saves instructions during a $status job without changing frozen context (persistent=$persistent)", async ({ status, persistent }) => {
    const agent = await createAgent();
    const originalInstructions = "ORIGINAL worker instructions: inspect the frozen evidence.";
    const savedInstructions = "UPDATED worker instructions: inspect the next assignment.";
    const worker = await createWorker(agent.id, { instructions: originalInstructions, persistent, tools: ["get_account"], schedule: "1h" });
    let releaseStart!: () => void, releaseResponse!: () => void;
    const startGate = { promise: new Promise<void>((resolve) => { releaseStart = resolve; }), resolve: () => releaseStart() };
    const responseGate = { promise: new Promise<void>((resolve) => { releaseResponse = resolve; }), resolve: () => releaseResponse() };
    const service = runtime.agents.subagents;
    const started = service.started.bind(service);
    // Hold a real admitted job before its running transition, not a synthetic database row.
    const starting = vi.spyOn(service, "started").mockImplementation(async (...args) => {
      if (status === "queued") await startGate.promise;
      return started(...args);
    });
    const prompts: string[] = [];
    faux.setResponses([
      async (request) => {
        prompts.push(JSON.stringify(request.messages.filter((message) => message.role === "system")));
        await responseGate.promise;
        return fauxAssistantMessage("Frozen assignment complete");
      },
      (request) => {
        prompts.push(JSON.stringify(request.messages.filter((message) => message.role === "system")));
        return fauxAssistantMessage("Updated assignment complete");
      },
    ]);
    try {
      const admitted = await service.run("owner", agent.id, worker.id, "Original assignment", randomUUID());
      await vi.waitFor(() => expect(starting).toHaveBeenCalledOnce());
      if (status === "running") await vi.waitFor(() => expect(prompts).toHaveLength(1));
      const beforeRun = await service.internalRun(agent.id, admitted.id);
      const beforeDefinition = (await detail(agent.id, worker.id)).definition;
      const frozen = await runtime.agents.execution.runContext(agent.id, beforeRun);
      expect(beforeRun.status).toBe(status);
      expect(beforeRun.config).toEqual(worker);
      expect(frozen.instructions).toContain(originalInstructions);
      expect(frozen.insightStatus).toBe("snapshot");
      if (status === "queued") expect(prompts).toEqual([]);

      const saved = await service.updateSection("owner", agent.id, worker.id, "instructions", {
        instructions: ` ${savedInstructions} `, tools: [], persistent: !persistent, schedule: "", name: "Ignored",
      });
      expect(saved).toEqual({ ...beforeDefinition, instructions: savedInstructions, updatedAt: expect.any(Number) });
      expect((await detail(agent.id, worker.id)).definition).toEqual(saved);
      expect(await service.internalRun(agent.id, admitted.id)).toEqual(beforeRun);
      expect(await runtime.agents.execution.runContext(agent.id, beforeRun)).toEqual(frozen);

      await expect(service.update("owner", agent.id, worker.id, { ...saved, instructions: "Full saves remain blocked" })).rejects.toMatchObject({ status: 409 });
      await expect(service.updateAssignments("owner", agent.id, worker.id, { enabled: true, delegatable: true, persistent, timeoutSeconds: 600 })).rejects.toMatchObject({ status: 409 });
      await expect(service.updateTools("owner", agent.id, worker.id, [])).rejects.toMatchObject({ status: 409 });
      await expect(service.updateIdentity("owner", agent.id, worker.id, "Changed", "Changed description")).rejects.toMatchObject({ status: 409 });
      for (const [section, patch] of [
        ["model", { provider: worker.provider, modelId: worker.modelId, thinkingLevel: "" }],
        ["schedule", { schedule: "15m", delaySeconds: 10, completion: "save" }],
        ["triggers", { triggers: worker.triggers }],
        ["enabled", { enabled: true }],
      ] as const) await expect(service.updateSection("owner", agent.id, worker.id, section, patch)).rejects.toMatchObject({ status: 409 });
      await expect(service.run("owner", agent.id, worker.id, "Overlapping assignment", randomUUID())).rejects.toMatchObject({ status: 409 });
      await expect(service.archive("owner", agent.id, worker.id)).rejects.toMatchObject({ status: 409 });
      expect((await detail(agent.id, worker.id)).definition).toEqual(saved);

      startGate.resolve(); responseGate.resolve();
      const first = await completed(agent.id, worker.id);
      expect(first.id).toBe(admitted.id);
      expect(first.config).toEqual(beforeRun.config);
      expect(await runtime.agents.execution.runContext(agent.id, first)).toEqual(frozen);
      expect(prompts[0]).toContain(originalInstructions);
      expect(prompts[0]).not.toContain(savedInstructions);

      await service.run("owner", agent.id, worker.id, "Next assignment", randomUUID());
      const next = await completed(agent.id, worker.id);
      expect(next.id).not.toBe(first.id);
      expect(next.config.instructions).toBe(savedInstructions);
      const nextContext = await runtime.agents.execution.runContext(agent.id, next);
      expect(nextContext.instructions).toContain(savedInstructions);
      expect(nextContext.instructions).not.toContain(originalInstructions);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(savedInstructions);
      expect(next.conversationId === first.conversationId).toBe(persistent);
      expect((await service.internalRun(agent.id, first.id)).config).toEqual(beforeRun.config);
      expect(await runtime.agents.execution.runContext(agent.id, first)).toEqual(frozen);
    } finally {
      startGate.resolve(); responseGate.resolve();
    }
  });

  it("aligns hourly/daily closes in UTC, deduplicates due runs and skips overlaps and downtime", async () => {
    const at = Date.parse("2026-10-16T10:12:00Z");
    expect(nextCandleRun(at, "1h", 30)).toBe(Date.parse("2026-10-16T11:00:30Z"));
    expect(nextCandleRun(at, "1d", 0)).toBe(Date.parse("2026-10-17T00:00:00Z"));
    expect(nextCandleRun(Date.parse("2026-10-16T11:00:30Z"), "1h", 30)).toBe(Date.parse("2026-10-16T12:00:30Z"));
    const agent = await createAgent(), worker = await createWorker(agent.id, { schedule: "1h" });
    const due = Date.now(); await patchDefinition(worker.id, { nextRunAt: due });
    faux.setResponses([fauxAssistantMessage("Hourly result")]);
    await Promise.all([runtime.agents.subagents.tick(due), runtime.agents.subagents.tick(due)]);
    const scheduled = await completed(agent.id, worker.id);
    expect(scheduled.task).toContain("Carry out your responsibilities according to your instructions.");
    expect(scheduled.task).toContain(new Date(due - worker.delaySeconds * 1000).toISOString());
    expect(scheduled.task).toContain(`endMs: ${due - worker.delaySeconds * 1000} (UTC milliseconds, exclusive closed-candle end)`);
    expect(scheduled.config.instructions).toBe(worker.instructions);
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
    const nextRunAt = (await detail(agent.id, worker.id)).definition.nextRunAt;
    expect(nextRunAt).toBeGreaterThan(due);
    expect((await runtime.agents.subagents.history("owner", agent.id, worker.id)).schedule).toEqual({ nextRunAt, updatedAt: worker.updatedAt });
    await patchDefinition(worker.id, { nextRunAt: due - 3 * 3600000 });
    await runtime.close(); runtime = await createRuntime(config(), options()); runtime.start(); await runtime.agents.subagents.tick();
    expect((await detail(agent.id, worker.id)).definition.nextRunAt).toBeGreaterThan(due);
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
  });

  it("continues pending recovery and due work after a repeatedly failing run", async () => {
    const agent = await createAgent();
    const broken = await createWorker(agent.id), healthy = await createWorker(agent.id);
    const due = await createWorker(agent.id, { schedule: "1h" });
    const now = Date.now();
    await patchDefinition(due.id, { nextRunAt: now - 120000 });
    await insertRuns([broken, healthy].map((worker, index) => ({
      id: `recovery-${index}`, agentId: agent.id, subagentId: worker.id, requestId: `recovery-${index}`,
      source: "manual" as const, task: "Recover", config: worker, createdAt: now,
    })));
    const service = runtime.agents.subagents;
    const internalRun = service.internalRun.bind(service);
    const read = vi.spyOn(service, "internalRun").mockImplementation((agentId, id) => {
      if (id === "recovery-0") return Promise.reject(new Error("Run reconciliation unavailable"));
      return internalRun(agentId, id);
    });
    faux.setResponses([fauxAssistantMessage("Healthy recovery")]);
    await service.tick(now);
    expect(read).toHaveBeenCalledWith(agent.id, "recovery-1");
    expect((await completed(agent.id, healthy.id)).result).toBe("Healthy recovery");
    expect((await detail(agent.id, due.id)).runs[0]?.status).toBe("skipped");
    expect(service.schedulerError).toBeNull();
    await service.tick(now);
    expect(read.mock.calls.filter(([, id]) => id === "recovery-0").length).toBeGreaterThanOrEqual(2);
    expect((await detail(agent.id, healthy.id)).runs).toHaveLength(1);
    expect((await internalRun(agent.id, "recovery-0")).taskId).toBeNull();
  });

  it.each(["inbox", "schedule"] as const)("continues %s workers after an unexpected admission failure", async (source) => {
    const agent = await createAgent();
    const patch = source === "inbox" ? { triggers: { ...defaultWorkerTriggers, inboxEnabled: true } } : { schedule: "1h" };
    const broken = await createWorker(agent.id, patch), healthy = await createWorker(agent.id, patch);
    const now = Date.now();
    if (source === "inbox") {
      await runtime.agents.subagents.delegate(agent.id, broken.id, "Broken inbox", randomUUID());
      await runtime.agents.subagents.delegate(agent.id, healthy.id, "Healthy inbox", randomUUID());
    } else {
      for (const worker of [broken, healthy]) await patchDefinition(worker.id, { nextRunAt: now });
    }
    const snapshot = runtime.agents.execution.snapshotRunTx.bind(runtime.agents.execution);
    vi.spyOn(runtime.agents.execution, "snapshotRunTx").mockImplementation((tx, run) => {
      if (run.subagentId === broken.id) throw new Error("Worker context unavailable");
      return snapshot(tx, run);
    });
    faux.setResponses([fauxAssistantMessage("Healthy worker")]);
    await runtime.agents.subagents.tick(now);
    expect((await completed(agent.id, healthy.id)).result).toBe("Healthy worker");
    expect((await detail(agent.id, broken.id)).runs).toEqual([]);
    if (source === "schedule") expect((await detail(agent.id, broken.id)).definition.nextRunAt).toBe(now);
    else expect(await runtime.database.documents(async (tx) => (await readWorkerRequests(tx, agent.id)).filter((request) => request.subagentId === broken.id && request.runId === null && request.discardedReason === null))).toHaveLength(1);
    expect(runtime.agents.subagents.schedulerError).toBeNull();
  });

  it("fails the pass when document storage becomes unavailable instead of treating it as an item failure", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id);
    await insertRuns({ id: "document-failure", agentId: agent.id, subagentId: worker.id, requestId: "document-failure", source: "manual", task: "Recover", config: worker, createdAt: Date.now() });
    const available = vi.spyOn(runtime.database, "available", "get");
    vi.spyOn(runtime.agents.subagents, "internalRun").mockImplementation(async () => {
      available.mockReturnValue(false);
      throw new Error("Document storage unavailable");
    });
    const healthy = await createWorker(agent.id, { schedule: "1h" });
    const now = Date.now();
    await patchDefinition(healthy.id, { nextRunAt: now - 120000 });
    await runtime.agents.subagents.tick(now);
    expect(runtime.agents.subagents.schedulerError).not.toBeNull();
    available.mockRestore();
    expect((await detail(agent.id, healthy.id)).runs).toEqual([]);
  });

  it.each(["shutdown", "deletion", "abort"] as const)("does not isolate %s as a recoverable item failure", async (lifecycle) => {
    const agent = await createAgent(), worker = await createWorker(agent.id);
    await insertRuns({ id: "lifecycle-failure", agentId: agent.id, subagentId: worker.id, requestId: "lifecycle-failure", source: "manual", task: "Recover", config: worker, createdAt: Date.now() });
    const healthy = await createWorker(agent.id, { schedule: "1h" });
    const now = Date.now();
    await patchDefinition(healthy.id, { nextRunAt: now - 120000 });
    vi.spyOn(runtime.agents.subagents, "internalRun").mockImplementation(async () => {
      if (lifecycle === "shutdown") void runtime.agents.subagents.drain();
      if (lifecycle === "deletion") vi.spyOn(runtime.agents, "signal").mockReturnValue(AbortSignal.abort());
      if (lifecycle === "abort") throw new DOMException("Cancelled", "AbortError");
      throw new Error("Lifecycle interrupted recovery");
    });
    await runtime.agents.subagents.tick(now);
    expect(runtime.agents.subagents.schedulerError).not.toBeNull();
    vi.restoreAllMocks();
    expect((await detail(agent.id, healthy.id)).runs).toEqual([]);
  });

  it("records scheduled overlap skips and bounds concurrent workers", async () => {
    faux = fauxProvider({ tokensPerSecond: 1 }); models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Long running worker assignment for concurrency checks.")));
    const agent = await createAgent();
    const workers = await Promise.all(Array.from({ length: 5 }, (_, index) => createWorker(agent.id, { name: `Worker ${index}`, schedule: index === 0 ? "1h" : "" })));
    const runs = [];
    for (const worker of workers.slice(0, 4)) runs.push(await runtime.agents.subagents.run("owner", agent.id, worker.id, "Work", randomUUID()));
    await expect(runtime.agents.subagents.run("owner", agent.id, workers[4]!.id, "Work", randomUUID())).rejects.toMatchObject({ status: 429 });
    const now = Date.now(); await patchDefinition(workers[0]!.id, { nextRunAt: now });
    await runtime.agents.subagents.tick(now);
    expect((await detail(agent.id, workers[0]!.id)).runs.some((run) => run.source === "schedule" && run.status === "skipped" && run.result.includes("active assignment"))).toBe(true);
    for (const run of runs) await runtime.agents.subagents.stop("owner", agent.id, run.id);
  }, 15000);

  it("retains an undispatched intent after a storage failure and retries it once", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id);
    const storage = await runtime.database.agentStorage(agent.id);
    const fail = vi.spyOn(storage, "commit").mockRejectedValueOnce(new Error("Dispatch storage failure"));
    const id = randomUUID();
    await expect(runtime.agents.subagents.run("owner", agent.id, worker.id, "Recover intent", id)).rejects.toThrow();
    fail.mockRestore();
    await vi.waitFor(async () => expect((await runtime.agents.owned("owner", agent.id)).state).toBe("failed"));
    const admitted = (await detail(agent.id, worker.id)).runs[0]!;
    const frozen = await runtime.agents.execution.runContext(agent.id, admitted);
    await runtime.agents.execution.insights.append(runtime.agents.execution.operator(agent.id, "owner"), "ui:after-intent", { scope: { kind: "agent" }, content: "NEW guidance after admission", reason: "Review completed while dispatch was interrupted", evidenceRefs: [] });
    faux.setResponses([fauxAssistantMessage("Recovered intent")]);
    await runtime.agents.retry("owner", agent.id);
    await runtime.agents.subagents.tick();
    const run = await completed(agent.id, worker.id); expect(run.result).toBe("Recovered intent");
    expect((await detail(agent.id, worker.id)).runs).toHaveLength(1);
    expect(await runtime.agents.execution.runContext(agent.id, run)).toEqual(frozen);
    expect(JSON.stringify((await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, run.id)).entries)).not.toContain("NEW guidance after admission");
  });

  it("records and reports task failures rather than leaving workers permanently active", async () => {
    const agent = await createAgent(), worker = await createWorker(agent.id, { completion: "notify" });
    vi.spyOn(runtime.agents.subagents, "started").mockRejectedValueOnce(new Error("Injected worker failure"));
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Fail safely", randomUUID());
    await vi.waitFor(async () => {
      await runtime.agents.subagents.tick();
      expect((await runtime.agents.chat("owner", agent.id)).messages.some((entry) => entry.text.includes("stopped unexpectedly"))).toBe(true);
    });
    expect((await detail(agent.id, worker.id)).runs[0]?.status).toBe("failed"); expect(faux.state.callCount).toBe(0);
  });

  it("does not resume an expired worker's model or tool work after downtime", async () => {
    faux = fauxProvider({ tokensPerSecond: 1 }); models.setProvider(faux.provider);
    const agent = await createAgent(), worker = await createWorker(agent.id, { timeoutSeconds: 30 });
    faux.setResponses([fauxAssistantMessage("Work interrupted before its deadline."), fauxAssistantMessage("Must not resume stale work")]);
    await runtime.agents.subagents.run("owner", agent.id, worker.id, "Expire during downtime", randomUUID());
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    await runtime.close(AbortSignal.abort());
    // Advance both the host and Harness clocks, not just the application record:
    // the runner persisted its original deadline when it admitted the input.
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31_000);
    runtime = await createRuntime(config(), options());
    expect(faux.state.callCount).toBe(1); runtime.start();
    await vi.waitFor(async () => expect((await detail(agent.id, worker.id)).runs[0]?.status).toBe("failed"));
    expect((await detail(agent.id, worker.id)).runs[0]?.result).toContain("30-second time limit"); expect(faux.state.callCount).toBe(1);
  }, 15000);

  it("recovers unfinished work only after host start without duplicating the run", async () => {
    faux = fauxProvider({ tokensPerSecond: 5 }); models.setProvider(faux.provider);
    const agent = await createAgent(), worker = await createWorker(agent.id, { completion: "notify" });
    faux.setResponses([fauxAssistantMessage("An interrupted research response that must be resumed after reopening."), fauxAssistantMessage("Recovered evidence")]);
    const run = await runtime.agents.subagents.run("owner", agent.id, worker.id, "Survive restart", randomUUID());
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    await runtime.close(AbortSignal.abort()); runtime = await createRuntime(config(), options());
    expect(faux.state.callCount).toBe(1);
    await runtime.agents.execution.insights.append(runtime.agents.execution.operator(agent.id, "owner"), "ui:while-paused", { scope: { kind: "agent" }, content: "Do not inject this into the recovered assignment", reason: "New revision while a run was suspended", evidenceRefs: [] });
    runtime.start();
    await vi.waitFor(async () => expect((await detail(agent.id, worker.id)).runs[0]?.result).toBe("Recovered evidence"), { timeout: 10000 });
    expect((await detail(agent.id, worker.id)).runs.map((entry) => entry.id)).toEqual([run.id]);
    expect((await runtime.agents.execution.runContext(agent.id, run)).insights!.agent.version).toBe(0);
    expect(JSON.stringify((await runtime.agents.subagents.runDetail("owner", agent.id, worker.id, run.id)).entries)).not.toContain("Do not inject this into the recovered assignment");
  }, 15000);
});
