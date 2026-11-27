import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putAuthRecord } from "../db/auth-schema.js";
import * as workerDocuments from "./subagent-documents.js";
import { createRuntime, type AppRuntime } from "../runtime.js";
import { testConfig } from "../test-config.js";

describe("bundled default sub-agent import", () => {
  let runtime: AppRuntime;
  let directory: string;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
  const config = () => testConfig({ APP_SQLITE_PATH: join(directory, "test.sqlite") });
  const options = { models, model, accountFeedFactory: () => ({ close: async () => {} }), journalFeedFactory: () => ({ close: async () => {} }), journalHistoryFetcher: async () => [] };
  const create = (include = false, request = randomUUID()) => runtime.agents.create("owner", "Desk", request, `0x${"a".repeat(40)}`, model, include);
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-default-subagents-"));
    runtime = await createRuntime(config(), options);
    await runtime.database.documents(async (tx) => {
      for (const id of ["owner", "other"]) await putAuthRecord(tx, "hvUsers", { id, name: id, email: `${id}@example.test`, emailVerified: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates paused linked copies alongside a new Agent, without starting work or granting trading authority", async () => {
    const agent = await create(true);
    const definitions = await runtime.agents.subagents.list("owner", agent.id);
    const workers = definitions.filter((row) => row.kind === "worker");
    expect(workers).toHaveLength(3);
    const analyst = workers.find((row) => row.templateOrigin?.id === "basic-analysis")!;
    const trader = workers.find((row) => row.templateOrigin?.id === "basic-trading")!;
    const reviewer = workers.find((row) => row.templateOrigin?.id === "basic-review")!;
    expect(trader.triggers).toEqual({ inboxEnabled: true, researchSources: [analyst.id], workerDelegates: [], fills: true, orderChanges: true });
    expect(analyst.schedule).toBe("15m");
    expect(analyst.templateOrigin?.version).toBe(14);
    expect(trader.templateOrigin?.version).toBe(10);
    for (const worker of [analyst, trader]) {
      expect(worker.tools).toEqual(expect.arrayContaining(["start_background_task", "stop_background_task", "list_subagent_runs", "get_subagent_run"]));
    }
    expect(reviewer.tools).not.toContain("start_background_task");
    expect(reviewer.tools).not.toContain("stop_background_task");
    expect(reviewer.schedule).toBe("1d");
    for (const worker of workers) {
      expect(worker).toMatchObject({ ...model, thinkingLevel: "", enabled: false, archived: false, persistent: false, conversationId: null, nextRunAt: null });
      expect(worker.tools).not.toContain("delegate_subagent");
      expect(worker.templateOrigin?.hash).toHaveLength(64);
    }
    expect(await runtime.agents.risk.get(agent.id)).toMatchObject({ tradingEnabled: false });
    expect(await runtime.database.documents(async (tx) => (await workerDocuments.readWorkerSubscriptions(tx, agent.id)).filter((row) => row.subagentId === trader.id))).toEqual([]);
    expect(await runtime.database.documents((tx) => workerDocuments.readSubagentRuns(tx, agent.id))).toEqual([]);
    expect((await runtime.agents.chat("owner", agent.id)).messages).toEqual([]);
  });

  it("allows creation without defaults, and never backfills on a creation retry", async () => {
    const request = randomUUID();
    const agent = await create(false, request);
    expect(await runtime.agents.subagents.list("owner", agent.id)).toHaveLength(1);
    expect((await create(true, request)).id).toBe(agent.id);
    expect(await runtime.agents.subagents.list("owner", agent.id)).toHaveLength(1);
  });

  it("deduplicates concurrent Agent creation with defaults", async () => {
    const request = randomUUID();
    const [one, two] = await Promise.all([create(true, request), create(true, request)]);
    expect(one.id).toBe(two.id);
    expect(await runtime.agents.subagents.list("owner", one.id)).toHaveLength(4);
  });

  it("imports a separate connected set and preserves edits/archives across retries and restarts", async () => {
    const agent = await create(true);
    const original = await runtime.agents.subagents.list("owner", agent.id);
    const request = randomUUID();
    const [first, retry] = await Promise.all([runtime.agents.subagents.importDefaults("owner", agent.id, request), runtime.agents.subagents.importDefaults("owner", agent.id, request)]);
    expect(retry).toEqual(first);
    expect(first.every((row) => !original.some((existing) => existing.id === row.id))).toBe(true);
    expect(first[1]!.triggers.researchSources).toEqual([first[0]!.id]);
    await runtime.agents.subagents.updateIdentity("owner", agent.id, first[0]!.id, "Custom analyst", "Keep this");
    await runtime.agents.subagents.updateTools("owner", agent.id, first[0]!.id, ["list_instruments"]);
    await runtime.agents.subagents.updateSection("owner", agent.id, first[0]!.id, "instructions", { instructions: "Keep these installed instructions" });
    await runtime.agents.subagents.archive("owner", agent.id, first[2]!.id);
    await runtime.close();
    runtime = await createRuntime(config(), options);
    const restored = await runtime.agents.subagents.importDefaults("owner", agent.id, request);
    expect(restored[0]).toMatchObject({ name: "Custom analyst", description: "Keep this", instructions: "Keep these installed instructions", tools: ["list_instruments"], enabled: false });
    expect(restored[2]!.archived).toBe(true);
    expect(await runtime.agents.subagents.list("owner", agent.id)).toHaveLength(7);
    expect((await runtime.agents.subagents.list("owner", agent.id)).filter((row) => original.some((entry) => entry.id === row.id))).toEqual(original);
  });

  it("scopes import IDs to the Agent and requires ownership and valid request IDs", async () => {
    const one = await create();
    const two = await runtime.agents.create("owner", "Second", randomUUID(), `0x${"b".repeat(40)}`, model);
    const request = randomUUID();
    await expect(runtime.agents.subagents.importDefaults("other", one.id, request)).rejects.toMatchObject({ status: 404 });
    await expect(runtime.agents.subagents.importDefaults("owner", one.id, "bad")).rejects.toThrow("valid request ID");
    const first = await runtime.agents.subagents.importDefaults("owner", one.id, request);
    const second = await runtime.agents.subagents.importDefaults("owner", two.id, request);
    expect(second.every((row) => !first.some((entry) => entry.id === row.id))).toBe(true);
    expect(second[1]!.triggers.researchSources).toEqual([second[0]!.id]);
  });

  it("activates the saved subscriptions only when the Trader is explicitly enabled", async () => {
    const agent = await create(true);
    const workers = await runtime.agents.subagents.list("owner", agent.id);
    const trader = workers.find((row) => row.templateOrigin?.id === "basic-trading")!;
    await runtime.agents.subagents.updateSection("owner", agent.id, trader.id, "enabled", { enabled: true });
    const subscriptions = await runtime.database.documents(async (tx) => (await workerDocuments.readWorkerSubscriptions(tx, agent.id)).filter((row) => row.subagentId === trader.id).map((row) => ({ eventType: row.eventType, sourceId: row.sourceId })));
    expect(subscriptions).toEqual(expect.arrayContaining([{ eventType: "research", sourceId: trader.triggers.researchSources[0] }, { eventType: "fill", sourceId: "" }, { eventType: "order_status", sourceId: "" }]));
  });

  it("rolls back every worker on import failure and the Agent on creation failure", async () => {
    const agent = await create();
    const put = workerDocuments.putSubagentDefinition;
    vi.spyOn(workerDocuments, "putSubagentDefinition").mockImplementation(async (tx, row) => {
      if (row.name === "Daily Reviewer") throw new Error("test import failure");
      await put(tx, row);
    });
    await expect(runtime.agents.subagents.importDefaults("owner", agent.id, randomUUID())).rejects.toThrow();
    expect(await runtime.agents.subagents.list("owner", agent.id)).toHaveLength(1);
    await expect(runtime.agents.create("owner", "Fail", randomUUID(), `0x${"c".repeat(40)}`, model, true)).rejects.toThrow();
    expect(await runtime.agents.list("owner")).toHaveLength(1);
  });
});
