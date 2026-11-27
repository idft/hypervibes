import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.js";
import { SharedDatabase } from "./shared-database.js";
import { insertAgent } from "./agent-schema.js";
import type { SubagentRow, SubagentRun } from "./subagent-schema.js";
import { putSubagentDefinition, putSubagentRun, readSubagentRuns } from "../agents/subagent-documents.js";

describe("background task document invariants", () => {
  let directory: string, database: SharedDatabase;
  const worker = (id: string, agentId: string): SubagentRow => ({ id, agentId, kind: "worker", name: id, description: "", instructions: "Observe", provider: "faux", modelId: "faux", thinkingLevel: "", tools: [], triggers: { inboxEnabled: false, workerDelegates: [], researchSources: [], fills: false, orderChanges: false }, templateOrigin: null, enabled: true, archived: false, delegatable: true, persistent: false, conversationId: null, schedule: "", delaySeconds: 0, nextRunAt: null, completion: "save", timeoutSeconds: 900, createdAt: 1, updatedAt: 1 });
  const row = (id: string, parentRunId: string | null = null, status: SubagentRun["status"] = "queued", agentId = "a", subagentId = "worker-a"): SubagentRun => ({ id, agentId, subagentId, requestId: id, source: "manual", task: "Assignment", config: worker(subagentId, agentId), status, phase: status === "queued" ? "queued" : status === "running" ? "executing" : "settled", parentRunId, childLabel: parentRunId ? id : null, instrument: "BTC", startHash: "hash", deadlineAt: null, deliveredAt: null, taskId: null, conversationId: null, result: "", createdAt: 1, finishedAt: null, reportedAt: null });
  const run = (...args: Parameters<typeof row>) => database.documents((tx) => putSubagentRun(tx, row(...args)));
  const patch = (id: string, patch: Partial<SubagentRun>) => database.documents(async (tx) => { const saved = (await readSubagentRuns(tx, "a")).find((run) => run.id === id)!; await putSubagentRun(tx, { ...saved, ...patch }); });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hv-background-documents-"));
    database = new SharedDatabase(openDatabase(join(directory, "app.sqlite")));
    await database.documents(async (tx) => {
      for (const id of ["a", "b"]) await insertAgent(tx, { id, userId: "owner", name: id, creationRequestId: id, state: "ready", enabled: true, conversationId: null, initialProvider: null, initialModelId: null, error: null, tradingAccountAddress: null, createdAt: 1, updatedAt: 1 });
      for (const [id, agentId] of [["worker-a", "a"], ["other-a", "a"], ["worker-b", "b"]]) await putSubagentDefinition(tx, worker(id!, agentId!));
    });
  });
  afterEach(async () => { await database.close(); rmSync(directory, { recursive: true, force: true }); });

  it("allows concurrent children but retains one active top-level assignment per worker", async () => {
    await run("parent"); await run("btc", "parent"); await run("eth", "parent", "running");
    await expect(run("second-parent")).rejects.toThrow();
    for (const phase of ["executing", "waiting", "settled"] as const) await patch("parent", { phase });
    await expect(patch("parent", { phase: "invalid" as SubagentRun["phase"] })).rejects.toThrow();
    await patch("parent", { status: "completed", phase: "settled" });
    await run("next-parent");
    expect(await database.documents((tx) => readSubagentRuns(tx, "a"))).toHaveLength(4);
  });

  it("rejects missing, forged, cross-worker, cross-Agent, self and nested parent links", async () => {
    await run("parent"); await run("child", "parent");
    await expect(run("missing", "absent")).rejects.toThrow();
    await expect(run("self", "self")).rejects.toThrow();
    await expect(run("grandchild", "child")).rejects.toThrow();
    await expect(run("wrong-worker", "parent", "queued", "a", "other-a")).rejects.toThrow();
    await expect(run("wrong-agent", "parent", "queued", "b", "worker-b")).rejects.toThrow();
    await expect(run("forged-agent", "parent", "queued", "b", "worker-a")).rejects.toThrow();
    await run("other-parent", null, "queued", "a", "other-a");
    await expect(patch("other-parent", { parentRunId: "child" })).rejects.toThrow();
    await expect(patch("parent", { parentRunId: "other-parent" })).rejects.toThrow();
    await expect(patch("parent", { subagentId: "other-a" })).rejects.toThrow();
    await expect(patch("child", { agentId: "b" })).rejects.toThrow();
    await expect(patch("child", { parentRunId: "other-parent" })).rejects.toThrow();
    expect(await database.documents((tx) => readSubagentRuns(tx, "a"))).toHaveLength(3);
  });

  it("counts all 32 children, including terminal children, for the fan-out limit", async () => {
    await run("parent");
    for (let index = 0; index < 32; index++) await run(`child-${index}`, "parent", index % 2 ? "completed" : "cancelled");
    await expect(run("overflow", "parent")).rejects.toThrow("32");
    await run("detached", null, "completed");
    await expect(patch("detached", { parentRunId: "parent" })).rejects.toThrow();
    await patch("child-0", { childLabel: "Renamed child" });
    expect(await database.documents(async (tx) => (await readSubagentRuns(tx, "a")).filter((run) => run.parentRunId === "parent"))).toHaveLength(32);
  });
});
