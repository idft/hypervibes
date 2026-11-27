import { spawnSync } from "node:child_process";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/worker-admission-crash.ts", import.meta.url));

it.each(["before-commit", "after-commit"] as const)("recovers worker admission after SIGKILL %s without duplicate work or effects", async (mode) => {
  const directory = await mkdtemp(join(tmpdir(), "hv-worker-admission-crash-"));
  const path = join(directory, "profile.sqlite");
  try {
    const killed = spawnSync(process.execPath, ["--import", "tsx", fixture, path, mode], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(killed.error, killed.stderr).toBeUndefined();
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    // The subprocess is dead. Expire only this disposable profile's orphaned
    // heartbeat instead of waiting for the production ownership lease timeout.
    const expired = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, expired, expired);
    const recovered = spawnSync(process.execPath, ["--import", "tsx", fixture, path, "recover"], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(recovered.error, recovered.stderr).toBeUndefined();
    expect(recovered.status, recovered.stderr).toBe(0);
    const report = JSON.parse(recovered.stdout.trim()) as {
      first: number; second: number;
      native: { tasks: unknown[]; conversations: number; entries: number };
    };
    expect(report.first).toBeTypeOf("number");
    expect(report.second).toBe(report.first);
    if (mode === "after-commit") expect(JSON.parse(killed.stdout.trim())).toEqual({ taskId: report.first });
    const committed = mode === "after-commit" ? 1 : 0;
    expect(report).toMatchObject({
      before: { tasks: committed, receipts: committed, admissions: committed, applicationTaskId: null },
      receipts: 1, admissions: 1,
      native: {
        conversations: 1, entries: 0,
        receipt: { taskId: report.first },
        admission: { taskId: report.first, run: { task: "Observe without effects", config: { tools: ["get_account"], instructions: "Keep the original frozen instructions." } } },
      },
      application: {
        definition: { tools: [], instructions: "Later configuration" },
        frozenContext: { instructions: "Keep the original frozen instructions." },
        runs: [{ taskId: report.first, status: "queued", conversationId: null, result: "", config: { tools: ["get_account"], instructions: "Keep the original frozen instructions." } }],
      },
    });
    expect(report.native.tasks).toHaveLength(1);
    expect(report.native.tasks[0]).toMatchObject({ id: report.first, input: { runId: "crash-run", reportOnly: false }, state: { checkpoint: { phase: "start" } } });
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 40_000);
