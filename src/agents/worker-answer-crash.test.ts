import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/worker-answer-crash.ts", import.meta.url));
type Report = {
  before: { status: string; until?: number; checkpoint: { phase: string; deadline: number; submission: number } };
  submissionsBefore: { id: number; status: string; requestId: string }[];
  settled: { status: string; outcome: { status: string } };
  finishes: { status: string; result: string }[];
  reported: number;
  modelCalls: number;
  first: {
    entries: { kind: string; data: unknown; model?: { role: string }[] }[];
    submissions: { id: number; status: string; requestId: string }[];
    runners: unknown[];
  };
};

it.each(["answer", "pending"] as const)("recovers a durable worker %s wait without replay or a new deadline", async (mode) => {
  const directory = await mkdtemp(join(tmpdir(), "hv-worker-answer-crash-"));
  const path = join(directory, "worker.sqlite");
  try {
    const killed = spawnSync(process.execPath, ["--import", "tsx", fixture, path, mode], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(killed.error, killed.stderr).toBeUndefined();
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const crash = JSON.parse(killed.stdout.trim()) as { barrier: { type: string }; modelCalls: number };
    expect(crash.barrier.type).toBe(mode === "answer" ? "submission" : "task");
    if (mode === "answer") expect(crash.modelCalls).toBe(1);
    const recovered = spawnSync(process.execPath, ["--import", "tsx", fixture, path, `recover-${mode}`], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(recovered.error, recovered.stderr).toBeUndefined();
    expect(recovered.status, recovered.stderr).toBe(0);
    const report = JSON.parse(recovered.stdout.trim()) as Report;
    expect(report.before.checkpoint).toMatchObject({ phase: "settle", deadline: 11000 });
    expect(report.submissionsBefore).toHaveLength(1);
    expect(report.submissionsBefore[0]).toMatchObject({ id: report.before.checkpoint.submission, requestId: "assignment:answer-run" });
    expect(report.settled).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
    expect(report.first.runners).toHaveLength(1);
    expect(report.first.submissions).toHaveLength(1);
    expect(report.first.submissions[0]?.id).toBe(report.submissionsBefore[0]?.id);
    expect(report.reported).toBe(1);
    const notifications = report.first.entries.filter((entry) => entry.kind === "hv.subagent-notification");
    expect(notifications).toHaveLength(1);
    if (mode === "answer") {
      // Recovery's clock is 20000, after the fixed 11000 deadline. The answer
      // committed at 1000 must win without another model request or report.
      expect(report.submissionsBefore[0]?.status).toBe("done");
      expect(report.finishes).toEqual([{ status: "completed", result: "One durable answer" }]);
      expect(report.modelCalls).toBe(0);
      expect(report.first.entries.filter((entry) => entry.model?.some((message) => message.role === "assistant"))).toHaveLength(1);
    } else {
      // The process reopens at 6000 and expires at 11000, not 16000. There
      // is no fake model answer and no renewal of the original 10-second limit.
      expect(report.before).toMatchObject({ status: "sleeping", until: 11000 });
      expect(report.finishes).toEqual([{ status: "failed", result: "Run stopped after reaching its 10-second time limit. The agent had not finished." }]);
      expect(report.first.entries.filter((entry) => entry.model?.some((message) => message.role === "assistant"))).toHaveLength(0);
    }
    // A second process proves the passive report is durable and the terminal
    // runner does not report or generate again, rather than just counting calls.
    const reopened = spawnSync(process.execPath, ["--import", "tsx", fixture, path, `recover-${mode}`], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(reopened.error, reopened.stderr).toBeUndefined();
    expect(reopened.status, reopened.stderr).toBe(0);
    const repeated = JSON.parse(reopened.stdout.trim()) as Report;
    expect(repeated.first).toEqual(report.first);
    expect(repeated.finishes).toEqual([]);
    expect(repeated.reported).toBe(0);
    expect(repeated.modelCalls).toBe(0);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 40_000);
