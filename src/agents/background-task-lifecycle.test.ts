import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime, type AppRuntime } from "../runtime.js";
import type { SubagentRun } from "../db/subagent-schema.js";
import { testConfig } from "../test-config.js";
import { seedUsers, patchRun } from "./document-test-fixtures.js";
import { readSubagentRuns, readWorkerRequests } from "./subagent-documents.js";
import { researchInput } from "../memory/test-fixture.js";
import type { SubagentInput } from "./subagent-input.js";
import { defaultWorkerTriggers } from "./worker-triggers.js";

const settings = (patch: Partial<SubagentInput> = {}): SubagentInput => ({ name: "Analyst", description: "Background lifecycle fixture", instructions: "Complete independent assignments. Publish evidence directly. Do not call exchange APIs.", provider: "faux", modelId: "faux-1", thinkingLevel: "", tools: ["start_background_task", "stop_background_task", "publish_research"], enabled: true, delegatable: true, persistent: false, schedule: "", delaySeconds: 1, completion: "save", timeoutSeconds: 900, ...patch });
const instruments = ["BTC", "ETH", "SOL"];
const userTexts = (messages: Message[]) => messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""));
const hasResult = (messages: Message[], tool: string) => messages.some((message) => message.role === "toolResult" && message.toolName === tool);
const outcome = (messages: Message[]) => userTexts(messages).find((text) => text.startsWith("[Background task outcomes"));
const start = (instrument: string) => fauxToolCall("start_background_task", { label: instrument, task: `CHILD ${instrument}: publish independent evidence`, instrument });
const toolAnswer = (messages: Message[], name: string) => {
  const message = messages.find((message) => message.role === "toolResult" && message.toolName === name);
  if (!message || message.role !== "toolResult") throw new Error(`Missing ${name} receipt`);
  return JSON.parse(message.content.filter((part) => part.type === "text").map((part) => part.text).join("")) as { runId: string };
};

/** Abort-aware model gates let cancellation and restart join without real model calls. */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return {
    release,
    async wait(signal?: AbortSignal) {
      if (signal?.aborted) return;
      let abort!: () => void;
      const cancelled = new Promise<void>((resolve) => { abort = resolve; signal?.addEventListener("abort", abort, { once: true }); });
      try { await Promise.race([promise, cancelled]); } finally { signal?.removeEventListener("abort", abort); }
    },
  };
}

describe("durable background task groups with faux models", () => {
  let runtime: AppRuntime, directory: string, agentId: string;
  let faux: ReturnType<typeof fauxProvider>, models: ReturnType<typeof createModels>;
  const gates: ReturnType<typeof gate>[] = [];
  const blocked = () => { const value = gate(); gates.push(value); return value; };
  const config = () => testConfig({ APP_SQLITE_PATH: join(directory, "app.sqlite") });
  const options = () => ({ models, model: { provider: "faux", modelId: "faux-1" }, accountFeedFactory: () => ({ close: async () => {} }), journalFeedFactory: () => ({ close: async () => {} }), journalHistoryFetcher: async () => [] });
  const worker = (patch: Partial<SubagentInput> = {}) => runtime.agents.subagents.create("owner", agentId, settings(patch), randomUUID());
  const read = (id: string) => runtime.agents.subagents.internalRun(agentId, id);
  const children = (id: string) => runtime.agents.subagents.childRuns(agentId, id);
  const respond = (factory: FauxResponseFactory) => faux.setResponses(Array.from({ length: 200 }, () => factory));
  const finished = async (id: string) => {
    await vi.waitFor(async () => expect((await read(id)).status).toBe("completed"), { timeout: 10000 });
    return read(id);
  };
  const reopen = async () => { await runtime.close(AbortSignal.abort()); runtime = await createRuntime(config(), options()); };

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-background-"));
    faux = fauxProvider(); models = createModels(); models.setProvider(faux.provider);
    runtime = await createRuntime(config(), options());
    await seedUsers(runtime.database);
    agentId = (await runtime.agents.create("owner", "Desk", randomUUID(), `0x${"a".repeat(40)}`)).id;
    runtime.start(); await runtime.agents.subagents.tick();
  });
  afterEach(async () => {
    for (const value of gates.splice(0)) value.release();
    await runtime.close(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true });
  });

  it.each([false, true])("publishes once per child and summarizes after all outcomes (children finish before yield: %s)", async (early) => {
    const analyst = await worker({ persistent: true, completion: "notify" });
    const trader = await worker({ name: "Trader", tools: [], triggers: { ...defaultWorkerTriggers, inboxEnabled: true, researchSources: [analyst.id] } });
    const childGate = blocked(), yieldGate = blocked();
    const summaries: string[] = [];
    let parentAtYield = false;
    const boundary = Math.floor(Date.now() / 3600000) * 3600000;
    respond(async (request, options) => {
      const assignment = userTexts(request.messages)[0] ?? "";
      const instrument = instruments.find((value) => assignment.startsWith(`CHILD ${value}:`));
      if (instrument) {
        await childGate.wait(options?.signal);
        return hasResult(request.messages, "publish_research") ? fauxAssistantMessage(`${instrument} published`) : fauxAssistantMessage(fauxToolCall("publish_research", researchInput(boundary, { instrument })), { stopReason: "toolUse" });
      }
      const report = outcome(request.messages);
      if (report) { summaries.push(report); return fauxAssistantMessage("FINAL: BTC, ETH and SOL coverage checked"); }
      if (!assignment.includes("PARENT")) return fauxAssistantMessage("Research event inspected; no trade");
      if (!hasResult(request.messages, "start_background_task")) return fauxAssistantMessage(instruments.map(start), { stopReason: "toolUse" });
      parentAtYield = true; await yieldGate.wait(options?.signal);
      return fauxAssistantMessage("YIELD: background evidence is not the final summary");
    });
    const parent = await runtime.agents.subagents.run("owner", agentId, analyst.id, "PARENT: analyze 3 instruments", randomUUID());
    await vi.waitFor(async () => { expect(await children(parent.id)).toHaveLength(3); expect(parentAtYield).toBe(true); });
    if (early) {
      childGate.release();
      await vi.waitFor(async () => expect((await children(parent.id)).every((child) => child.status === "completed")).toBe(true), { timeout: 10000 });
      expect((await read(parent.id)).status).toBe("running");
      yieldGate.release();
    } else {
      yieldGate.release();
      await vi.waitFor(async () => expect(await read(parent.id)).toMatchObject({ status: "running", phase: "waiting", result: expect.stringContaining("YIELD") }));
      await expect(runtime.agents.subagents.run("owner", agentId, analyst.id, "Overlapping parent", randomUUID())).rejects.toMatchObject({ status: 409 });
      childGate.release();
    }
    expect((await finished(parent.id)).result).toBe("FINAL: BTC, ETH and SOL coverage checked");
    const group = await children(parent.id);
    expect(new Set([(await read(parent.id)).conversationId, ...group.map((child) => child.conversationId)]).size).toBe(4);
    expect(new Set(group.map((child) => child.conversationId)).size).toBe(3);
    for (const child of group) {
      expect(child).toMatchObject({ subagentId: analyst.id, parentRunId: parent.id, status: "completed", phase: "settled", deliveredAt: expect.any(Number), deadlineAt: parent.deadlineAt, startHash: expect.any(String) });
      expect(child.config.persistent).toBe(false);
      expect(child.config.tools).toContain("publish_research");
      expect(child.config.tools).not.toContain("start_background_task");
      expect(child.config.tools).not.toContain("delegate_subagent");
    }
    const publications = (await runtime.agents.execution.memories.list(agentId)).items;
    expect(publications).toHaveLength(3);
    expect(new Set(publications.map((memory) => memory.sourceRunId))).toEqual(new Set(group.map((child) => child.id)));
    expect(publications.every((memory) => memory.producerSubagentId === analyst.id)).toBe(true);
    expect(summaries).toHaveLength(1);
    for (const child of group) expect(summaries[0]).toContain(child.id);
    await vi.waitFor(async () => expect((await runtime.agents.chat("owner", agentId)).messages.filter((message) => message.text.startsWith(`[Subagent ${analyst.name};`))).toHaveLength(1));
    await vi.waitFor(async () => {
      const requests = await runtime.database.documents(async (tx) => (await readWorkerRequests(tx, agentId)).filter((request) => request.subagentId === trader.id));
      expect(requests).toHaveLength(3);
      expect(requests.every((request) => request.runId !== null)).toBe(true);
      expect(requests.flatMap((request) => request.payload.researchRefs).sort()).toEqual(publications.map((memory) => memory.ref).sort());
    }, { timeout: 10000 });
    expect((await runtime.agents.subagents.detail("owner", agentId, analyst.id)).runs.map((run) => run.id)).toEqual([parent.id]);
    const parentDetail = await runtime.agents.subagents.runDetail("owner", agentId, analyst.id, parent.id);
    expect(parentDetail.children).toHaveLength(3);
    expect(parentDetail.children!.every((child) => child.publicationCount === 1)).toBe(true);
    expect(parentDetail.children![0]!.run).not.toHaveProperty("config");
    expect(parentDetail.children![0]!.run).not.toHaveProperty("task");
    const childDetail = await runtime.agents.subagents.runDetail("owner", agentId, analyst.id, group[0]!.id);
    expect(childDetail.parent).toEqual({ id: parent.id, label: analyst.name });
    expect(parentDetail.entries.some((entry) => entry.kind === "pi.user" && JSON.stringify(entry).includes("Background task outcomes"))).toBe(true);
  });

  it("lets 4 parents yield without deadlock and admits at most 4 executing conversations", async () => {
    const admission = blocked(), execution = blocked();
    let entered = 0, peak = 0;
    respond(async (request, options) => {
      const assignment = userTexts(request.messages)[0] ?? "";
      if (assignment.startsWith("CHILD")) {
        entered++;
        const occupied = await runtime.database.documents(async (tx) => (await readSubagentRuns(tx, agentId)).filter((run) => run.phase === "executing" && ["queued", "running"].includes(run.status)).length);
        peak = Math.max(peak, occupied);
        await execution.wait(options?.signal);
        return fauxAssistantMessage("Child complete");
      }
      if (outcome(request.messages)) return fauxAssistantMessage("Parent complete");
      await admission.wait(options?.signal);
      return hasResult(request.messages, "start_background_task") ? fauxAssistantMessage("Yield") : fauxAssistantMessage([start("BTC"), start("ETH")], { stopReason: "toolUse" });
    });
    const parents: SubagentRun[] = [];
    for (let index = 0; index < 4; index++) {
      const definition = await worker({ name: `Parent ${index}` });
      parents.push(await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT capacity", randomUUID()));
    }
    await vi.waitFor(() => expect(faux.state.callCount).toBe(4));
    admission.release();
    await vi.waitFor(async () => {
      expect(await runtime.database.documents(async (tx) => (await readSubagentRuns(tx, agentId)).filter((run) => run.parentRunId !== null))).toHaveLength(8);
      expect(entered).toBe(4);
      for (const parent of parents) expect(await read(parent.id)).toMatchObject({ status: "running", phase: "waiting" });
    }, { timeout: 10000 });
    expect(peak).toBe(4);
    expect(await runtime.database.documents(async (tx) => (await readSubagentRuns(tx, agentId)).filter((run) => run.phase === "queued"))).toHaveLength(4);
    const first = parents[0]!;
    await expect(runtime.agents.subagents.run("owner", agentId, first.subagentId, "Overlap", randomUUID())).rejects.toMatchObject({ status: 409 });
    execution.release();
    for (const parent of parents) await finished(parent.id);
    expect(entered).toBe(8); expect(peak).toBeLessThanOrEqual(4);
  });

  it("stops one child through the tool without stopping its sibling or parent", async () => {
    const execution = blocked();
    const reports: string[] = [];
    respond(async (request, options) => {
      if ((userTexts(request.messages)[0] ?? "").startsWith("CHILD")) { await execution.wait(options?.signal); return fauxAssistantMessage("Sibling finished"); }
      const report = outcome(request.messages);
      if (report) { reports.push(report); return fauxAssistantMessage("Partial coverage: BTC cancelled, ETH finished"); }
      if (!hasResult(request.messages, "start_background_task")) return fauxAssistantMessage([start("BTC"), start("ETH")], { stopReason: "toolUse" });
      if (!hasResult(request.messages, "stop_background_task")) return fauxAssistantMessage(fauxToolCall("stop_background_task", { run_id: toolAnswer(request.messages, "start_background_task").runId }), { stopReason: "toolUse" });
      return fauxAssistantMessage("Yield for surviving child");
    });
    const definition = await worker();
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT isolated cancellation", randomUUID());
    await vi.waitFor(async () => {
      const group = await children(parent.id);
      expect(group).toHaveLength(2);
      expect(group.find((child) => child.childLabel === "BTC")?.status).toBe("cancelled");
      expect(group.find((child) => child.childLabel === "ETH")?.status).toBe("running");
      expect(await read(parent.id)).toMatchObject({ status: "running", phase: "waiting" });
    }, { timeout: 10000 });
    execution.release(); await finished(parent.id);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("cancelled"); expect(reports[0]).toContain("ETH");
  });

  it.each(["parent-stop", "agent-disable"] as const)("stops queued and executing children on %s", async (action) => {
    const execution = blocked();
    respond(async (request, options) => {
      if ((userTexts(request.messages)[0] ?? "").startsWith("CHILD")) { await execution.wait(options?.signal); return fauxAssistantMessage("Must not become a final parent summary"); }
      return hasResult(request.messages, "start_background_task") ? fauxAssistantMessage("Yield") : fauxAssistantMessage(Array.from({ length: 6 }, (_, index) => start(`COIN${index}`)), { stopReason: "toolUse" });
    });
    const definition = await worker();
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT stop group", randomUUID());
    await vi.waitFor(async () => { const group = await children(parent.id); expect(group).toHaveLength(6); expect(group.filter((child) => child.phase === "executing")).toHaveLength(4); expect(group.filter((child) => child.phase === "queued")).toHaveLength(2); });
    if (action === "agent-disable") await runtime.agents.setEnabled("owner", agentId, false);
    else await runtime.agents.subagents.stop("owner", agentId, parent.id);
    await vi.waitFor(async () => {
      expect(await read(parent.id)).toMatchObject({ status: "cancelled", phase: "settled" });
      expect((await children(parent.id)).map(({ status, phase }) => ({ status, phase }))).toEqual(Array.from({ length: 6 }, () => ({ status: "cancelled", phase: "settled" })));
    });
    const calls = faux.state.callCount;
    execution.release(); await runtime.agents.subagents.tick();
    expect(faux.state.callCount).toBe(calls);
  });

  it("recovers a waiting group without duplicate children, publications or outcome reports", async () => {
    const completion = blocked();
    const boundary = Math.floor(Date.now() / 3600000) * 3600000;
    const reports: string[] = [];
    const waitingChildren = new Set<string>();
    respond(async (request, options) => {
      const assignment = userTexts(request.messages)[0] ?? "";
      const instrument = instruments.find((value) => assignment.startsWith(`CHILD ${value}:`));
      if (instrument) {
        if (!hasResult(request.messages, "publish_research")) return fauxAssistantMessage(fauxToolCall("publish_research", researchInput(boundary, { instrument })), { stopReason: "toolUse" });
        waitingChildren.add(instrument);
        await completion.wait(options?.signal); return fauxAssistantMessage(`${instrument} published`);
      }
      const report = outcome(request.messages);
      if (report) { reports.push(report); return fauxAssistantMessage("Recovered coverage complete"); }
      return hasResult(request.messages, "start_background_task") ? fauxAssistantMessage("Yield") : fauxAssistantMessage(instruments.map(start), { stopReason: "toolUse" });
    });
    const definition = await worker({ completion: "notify" });
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT survive restart", randomUUID());
    await vi.waitFor(async () => {
      expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(3);
      expect(await read(parent.id)).toMatchObject({ status: "running", phase: "waiting" });
      // Each child must enter its post-publication model gate before closing.
      // Publication alone does not imply that the next model call has started.
      expect(waitingChildren.size).toBe(3);
    }, { timeout: 10000 });
    const admitted = await children(parent.id), calls = faux.state.callCount;
    await reopen(); expect(faux.state.callCount).toBe(calls);
    runtime.start();
    await vi.waitFor(() => expect(faux.state.callCount).toBeGreaterThanOrEqual(calls + 3), { timeout: 10000 });
    completion.release(); await finished(parent.id);
    expect((await children(parent.id)).map((child) => child.id).sort()).toEqual(admitted.map((child) => child.id).sort());
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(3);
    expect(reports).toHaveLength(1);
    expect((await children(parent.id)).every((child) => child.deliveredAt !== null)).toBe(true);
    await vi.waitFor(async () => expect((await runtime.agents.chat("owner", agentId)).messages.filter((message) => message.text.includes("Recovered coverage complete"))).toHaveLength(1));
    const settledCalls = faux.state.callCount;
    await reopen(); runtime.start(); await runtime.agents.subagents.tick();
    expect(faux.state.callCount).toBe(settledCalls);
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(3);
    expect((await runtime.agents.chat("owner", agentId)).messages.filter((message) => message.text.includes("Recovered coverage complete"))).toHaveLength(1);
  }, 30000);

  it.each(["parent", "child"] as const)("recovers a committed %s stop before Durable records its abort", async (target) => {
    const execution = blocked(), entered = new Set<string>();
    const evidenceAsOf = Math.floor(Date.now() / 3600000) * 3600000;
    respond(async (request, options) => {
      const assignment = userTexts(request.messages).reverse().find((text) => /^(CHILD|PARENT|BASELINE)/.test(text)) ?? "";
      if (assignment.startsWith("BASELINE")) return fauxAssistantMessage("Persistent conversation established");
      const instrument = instruments.find((value) => assignment.startsWith(`CHILD ${value}:`));
      if (instrument) {
        entered.add(instrument);
        await execution.wait(options?.signal);
        return fauxAssistantMessage(fauxToolCall("publish_research", researchInput(evidenceAsOf, { instrument })), { stopReason: "toolUse" });
      }
      if (outcome(request.messages)) return fauxAssistantMessage("Cancelled child coverage reported");
      return hasResult(request.messages, "start_background_task") ? fauxAssistantMessage("Yield") : fauxAssistantMessage(start("BTC"), { stopReason: "toolUse" });
    });
    const definition = await worker({ persistent: true });
    const baseline = await runtime.agents.subagents.run("owner", agentId, definition.id, "BASELINE establish persistent ownership", randomUUID());
    await finished(baseline.id);
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT interrupted cancellation", randomUUID());
    await vi.waitFor(async () => {
      expect(entered.has("BTC")).toBe(true);
      expect(await read(parent.id)).toMatchObject({ status: "running", phase: "waiting" });
    });
    const child = (await children(parent.id))[0]!;
    // Pause the application scheduler before committing the crash-boundary
    // intent. No tick or stop API can record Durable's abort before reopen.
    await runtime.agents.subagents.drain();
    await patchRun(runtime.database, target === "parent" ? parent.id : child.id, { phase: "settled" });
    await expect(runtime.agents.execution.memories.publishResearch({ agentId, userId: null, subagentId: definition.id, runId: child.id, conversationId: child.conversationId, toolTaskId: 999999 }, "after-stop", researchInput(evidenceAsOf))).rejects.toMatchObject({ status: 409 });
    const calls = faux.state.callCount;
    await reopen(); expect(faux.state.callCount).toBe(calls);
    runtime.start();
    await vi.waitFor(async () => expect(await read(child.id)).toMatchObject({ status: "cancelled", phase: "settled" }), { timeout: 10000 });
    if (target === "parent") {
      await vi.waitFor(async () => expect(await read(parent.id)).toMatchObject({ status: "cancelled", phase: "settled" }));
      expect(faux.state.callCount).toBe(calls);
    } else {
      expect((await finished(parent.id)).result).toBe("Cancelled child coverage reported");
      expect(faux.state.callCount).toBe(calls + 1);
    }
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(0);
  }, 15000);

  it.each([false, true])("returns a successful admission receipt after dispatch failure and recovers once (restart: %s)", async (restart) => {
    const admission = blocked(), yieldGate = blocked();
    const evidenceAsOf = Math.floor(Date.now() / 3600000) * 3600000;
    let interrupted = false, parentAtYield = false, retries = 0;
    let receipt: Extract<Message, { role: "toolResult" }> | undefined;
    respond(async (request, options) => {
      if ((userTexts(request.messages)[0] ?? "").startsWith("CHILD")) {
        return hasResult(request.messages, "publish_research") ? fauxAssistantMessage("BTC published") : fauxAssistantMessage(fauxToolCall("publish_research", researchInput(evidenceAsOf)), { stopReason: "toolUse" });
      }
      if (outcome(request.messages)) return fauxAssistantMessage("Recovered admitted child");
      if (!hasResult(request.messages, "start_background_task")) { await admission.wait(options?.signal); return fauxAssistantMessage(start("BTC"), { stopReason: "toolUse" }); }
      receipt = request.messages.find((message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult" && message.toolName === "start_background_task");
      // A model can retry a failed tool call with a new tool-task identity.
      if (receipt?.isError && retries++ === 0) return fauxAssistantMessage(start("BTC"), { stopReason: "toolUse" });
      parentAtYield = true; await yieldGate.wait(options?.signal); return fauxAssistantMessage("Yield");
    });
    const definition = await worker();
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT dispatch failure", randomUUID());
    const originalRead = runtime.agents.subagents.internalRun.bind(runtime.agents.subagents);
    // dispatch reads the parent after application admission, before creating the
    // Durable receipt. Keep dispatch unavailable until the model sees its receipt.
    const fault = vi.spyOn(runtime.agents.subagents, "internalRun").mockImplementation(async (agent, id) => {
      const run = await originalRead(agent, id);
      if (id === parent.id && (await children(id)).some((child) => child.taskId === null)) {
        interrupted = true; throw new Error("Injected dispatch failure after child admission");
      }
      return run;
    });
    admission.release();
    await vi.waitFor(async () => {
      expect(interrupted).toBe(true); expect(parentAtYield).toBe(true);
      const group = await children(parent.id);
      expect(group).toHaveLength(1); expect(group[0]).toMatchObject({ status: "queued", taskId: null, conversationId: null });
    });
    const admitted = (await children(parent.id))[0]!;
    expect(receipt).toMatchObject({ isError: false, toolName: "start_background_task" });
    expect(toolAnswer([receipt!], "start_background_task")).toMatchObject({ runId: admitted.id, parentRunId: parent.id, status: "queued" });
    expect(retries).toBe(0);
    fault.mockRestore();
    if (restart) { await reopen(); runtime.start(); }
    else await runtime.agents.subagents.tick();
    yieldGate.release();
    expect((await finished(parent.id)).result).toBe("Recovered admitted child");
    const group = await children(parent.id);
    expect(group).toHaveLength(1);
    expect(group[0]).toMatchObject({ id: admitted.id, status: "completed", deliveredAt: expect.any(Number) });
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(1);
    const detail = await runtime.agents.subagents.runDetail("owner", agentId, definition.id, parent.id);
    expect(detail.tools?.filter((tool) => tool.name === "start_background_task")).toHaveLength(1);
    await runtime.agents.subagents.tick();
    expect((await children(parent.id)).map((child) => child.id)).toEqual([admitted.id]);
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(1);
  }, 15000);

  it.each(["before-yield", "after-delivery"] as const)("replays a parent interrupted %s without duplicate child effects or automatic inputs", async (boundary) => {
    const pause = blocked();
    let paused = false;
    const evidenceAsOf = Math.floor(Date.now() / 3600000) * 3600000;
    respond(async (request, options) => {
      if ((userTexts(request.messages)[0] ?? "").startsWith("CHILD")) {
        return hasResult(request.messages, "publish_research") ? fauxAssistantMessage("BTC published") : fauxAssistantMessage(fauxToolCall("publish_research", researchInput(evidenceAsOf)), { stopReason: "toolUse" });
      }
      if (outcome(request.messages)) {
        if (boundary === "after-delivery") { paused = true; await pause.wait(options?.signal); }
        return fauxAssistantMessage("Final replay-safe coverage");
      }
      if (!hasResult(request.messages, "start_background_task")) return fauxAssistantMessage(start("BTC"), { stopReason: "toolUse" });
      if (boundary === "before-yield") { paused = true; await pause.wait(options?.signal); }
      return fauxAssistantMessage("Yield");
    });
    const definition = await worker();
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT interrupted boundary", randomUUID());
    await vi.waitFor(async () => {
      expect(paused).toBe(true);
      const group = await children(parent.id);
      expect(group).toHaveLength(1); expect(group[0]!.status).toBe("completed");
      expect(group[0]!.deliveredAt !== null).toBe(boundary === "after-delivery");
      expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(1);
    }, { timeout: 10000 });
    const admitted = (await children(parent.id))[0]!;
    await reopen(); pause.release(); runtime.start();
    expect((await finished(parent.id)).result).toBe("Final replay-safe coverage");
    expect((await children(parent.id)).map((child) => child.id)).toEqual([admitted.id]);
    expect((await runtime.agents.execution.memories.list(agentId)).items).toHaveLength(1);
    const detail = await runtime.agents.subagents.runDetail("owner", agentId, definition.id, parent.id);
    const inputs = userTexts(detail.entries.flatMap((entry) => entry.model ?? []));
    expect(inputs.filter((text) => text.startsWith("[Background task outcomes"))).toHaveLength(1);
    expect(detail.tools?.filter((tool) => tool.name === "start_background_task")).toHaveLength(1);
  }, 15000);

  it("uses one fixed deadline for queued and executing children and never resumes an expired group", async () => {
    const execution = blocked();
    let summaries = 0;
    respond(async (request, options) => {
      if ((userTexts(request.messages)[0] ?? "").startsWith("CHILD")) { await execution.wait(options?.signal); return fauxAssistantMessage("Interrupted by shared deadline"); }
      if (outcome(request.messages)) { summaries++; return fauxAssistantMessage("Must not resume expired parent"); }
      return hasResult(request.messages, "start_background_task") ? fauxAssistantMessage("Yield") : fauxAssistantMessage(Array.from({ length: 6 }, (_, index) => start(`COIN${index}`)), { stopReason: "toolUse" });
    });
    const definition = await worker({ timeoutSeconds: 30 });
    const parent = await runtime.agents.subagents.run("owner", agentId, definition.id, "PARENT shared deadline", randomUUID());
    await vi.waitFor(async () => {
      const group = await children(parent.id);
      expect(group).toHaveLength(6);
      expect(group.every((child) => child.deadlineAt === parent.deadlineAt)).toBe(true);
      expect(group.filter((child) => child.phase === "executing")).toHaveLength(4);
      expect(group.filter((child) => child.phase === "queued")).toHaveLength(2);
    });
    await vi.waitFor(async () => {
      expect(await read(parent.id)).toMatchObject({ status: "failed", phase: "settled" });
      expect((await children(parent.id)).every((child) => child.phase === "settled" && ["failed", "cancelled"].includes(child.status))).toBe(true);
    }, { timeout: 35000 });
    expect(summaries).toBe(0);
    expect((await read(parent.id)).result).toMatch(/expired|time limit/);
    const calls = faux.state.callCount;
    await reopen(); runtime.start(); await runtime.agents.subagents.tick();
    expect(faux.state.callCount).toBe(calls);
    expect((await children(parent.id)).every((child) => child.deadlineAt === parent.deadlineAt)).toBe(true);
  }, 45000);
});
