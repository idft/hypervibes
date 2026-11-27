import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, SubmissionSettled, type SubmissionRecord } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { createSubagentExtension, RunReceipt } from "./subagent-extension.js";
import { backgroundOutcomeReportLimit } from "./background-task-outcomes.js";
import type { SubagentRun } from "../db/subagent-schema.js";

type Service = Parameters<typeof createSubagentExtension>[0];
type Execution = Parameters<typeof createSubagentExtension>[4];
type Runner = ReturnType<typeof createSubagentExtension>["runner"]["definition"];
type Runtime = Parameters<Runner["phases"]["execute"]>[1];
type Change = Parameters<Runtime["commit"]>[0];
type NextState = Exclude<Awaited<ReturnType<Change>>, undefined>;

function fixture() {
  const run = { id: "run", task: "Observe", createdAt: 1000, status: "running", phase: "executing", source: "delegation", parentRunId: null as string | null, result: "Evidence", config: { timeoutSeconds: 10, name: "Worker", tools: ["get_subagent_run"] } };
  const service = {
    internalRun: vi.fn(async () => run), started: vi.fn(async () => {}),
    finish: vi.fn(async () => {}), reported: vi.fn(async () => {}),
    reportWhenReady: vi.fn(async () => false), acquireSlot: vi.fn(async () => true),
    yieldRun: vi.fn(async (): Promise<SubagentRun[]> => []), stopGroup: vi.fn(async () => {}),
    settleChildren: vi.fn(async () => {}),
    childRuns: vi.fn(async (): Promise<SubagentRun[]> => []), delivered: vi.fn(async () => {}),
  };
  const runner = createSubagentExtension(service as unknown as Service, "agent", defineExtension({ name: "test" }), [], {} as Execution).runner.definition;
  const wait = vi.fn(async () => ({ status: "done", type: "input", answer: 1 }));
  const child = { admit: vi.fn(async () => 7), submit: vi.fn(async () => ({ wait })), abort: vi.fn(async () => {}) };
  const tx = {
    submissionByRequest: vi.fn(async (): Promise<SubmissionRecord | undefined> => undefined),
    submission: vi.fn(async (): Promise<SubmissionRecord | undefined> => ({ id: 7, conversationId: 3, type: "input", status: "placed", entry: 1, requestId: "assignment:run", notify: { taskId: 2, key: "assignment:run" } } as SubmissionRecord)),
    entry: vi.fn(async () => ({ model: [{ role: "assistant", content: "Answer" }] })),
  };
  const states: NextState[] = [];
  const cancel = vi.fn();
  let fire = () => {};
  const runtime = {
    now: vi.fn(() => 4000), conversationId: 1, signal: new AbortController().signal,
    conversation: vi.fn(async () => child),
    commit: vi.fn(async (change: Change) => {
      const next = await change(tx as unknown as Parameters<Change>[0], {} as Parameters<Change>[1]);
      if (next) states.push(next);
    }),
    readSignal: vi.fn(async (): Promise<{ kind: "expired" } | { kind: "value"; value: SubmissionRecord } | undefined> => undefined),
    sleepUntil: vi.fn(async () => {}),
    setTimer: vi.fn((callback: () => void) => { fire = callback; return cancel; }),
  };
  const executeTask = { id: 2, input: { runId: "run" }, state: { checkpoint: { phase: "execute", child: 3 } } } as Parameters<Runner["phases"]["execute"]>[0];
  const execute = () => runner.phases.execute(executeTask, runtime as unknown as Runtime, context);
  const checkpoint: { phase: "settle"; child: number; submission: number; key: string; deadline: number; reports?: string[]; legacy?: true } = { phase: "settle", child: 3, submission: 7, key: "assignment:run", deadline: 11000 };
  const settle = () => runner.phases.settle({ id: 2, input: { runId: "run" }, state: { checkpoint } } as Parameters<Runner["phases"]["settle"]>[0], runtime as unknown as Runtime, context);
  const answer = () => tx.submission.mockResolvedValue({ id: 7, conversationId: 3, type: "input", status: "done", entry: 1, answer: 8, requestId: "assignment:run", notify: { taskId: 2, key: "assignment:run" } } as SubmissionRecord);
  return { runner, service, run, runtime, child, wait, tx, states, execute, settle, checkpoint, answer, cancel, fire: () => fire() };
}

describe("subagent runner checkpoint and deadline compatibility", () => {
  it("preserves the task version and initial checkpoint shapes", () => {
    const { runner } = fixture();
    expect(runner.version).toBe(1);
    expect(runner.initial({ runId: "run" })).toEqual({ phase: "start" });
    expect(runner.initial({ runId: "run", reportOnly: true })).toEqual({ phase: "report" });
    expect(RunReceipt.definition.checkpointWhen({ taskId: null }, [], { deltasSinceBase: 0 })).toBe(false);
  });

  it("atomically admits the assignment and parks at its fixed deadline", async () => {
    const f = fixture();
    await f.execute();
    expect(f.child.admit).toHaveBeenCalledWith(f.tx, expect.objectContaining({ type: "input", requestId: "assignment:run", notify: { taskId: 2, key: "assignment:run" } }));
    expect(f.states).toContainEqual({ status: "sleeping", until: 11000, signals: [SubmissionSettled.key("assignment:run")], checkpoint: f.checkpoint });
    expect(f.child.submit).not.toHaveBeenCalled();
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
    expect(f.service.finish).not.toHaveBeenCalled();
  });

  it.each([true, false])("submits bounded child outcomes with retrieval permission %s", async (canInspect) => {
    const f = fixture();
    f.run.config.tools = canInspect ? ["get_subagent_run"] : [];
    const children = Array.from({ length: 4 }, (_, index) => ({ id: `child-${index}`, childLabel: `Task ${index}`, instrument: "BTC", status: "completed", result: "x".repeat(20000) } as SubagentRun));
    f.service.childRuns.mockResolvedValue(children);
    const reports = children.map((child) => child.id).reverse();
    const key = `background-results:run:${[...reports].sort().join(",")}`;
    const task = { id: 2, input: { runId: "run" }, state: { checkpoint: { phase: "execute", child: 3, reports } } } as Parameters<Runner["phases"]["execute"]>[0];
    await f.runner.phases.execute(task, f.runtime as unknown as Runtime, context);
    expect(f.child.admit).toHaveBeenCalledWith(f.tx, {
      type: "input", content: expect.any(String), requestId: key, notify: { taskId: 2, key },
    });
    const submitted = f.child.admit.mock.calls[0] as unknown as [unknown, { content: string }];
    const content = submitted[1].content;
    expect(content.length).toBeLessThanOrEqual(backgroundOutcomeReportLimit);
    expect(content).toContain("Result preview truncated");
    for (const child of children) {
      expect(content).toContain(`[run ${child.id}; completed;`);
      expect(child.result).toHaveLength(20000);
    }
    expect(content).toContain(canInspect ? "call get_subagent_run" : "get_subagent_run is unavailable");
    expect(f.service.delivered).toHaveBeenCalledWith("agent", "run", reports);
    f.service.delivered.mockClear();
    Object.assign(f.checkpoint, { reports, key });
    await f.settle();
    expect(f.service.delivered).toHaveBeenCalledWith("agent", "run", reports);
  });

  it("propagates admission errors without finishing the run", async () => {
    const f = fixture();
    const error = new Error("Invocation ended");
    f.child.admit.mockRejectedValueOnce(error);
    await expect(f.execute()).rejects.toBe(error);
    expect(f.states).toEqual([]);
    expect(f.service.finish).not.toHaveBeenCalled();
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
  });

  it("reads the committed answer and completes without a live submission wait", async () => {
    const f = fixture();
    f.answer();
    await f.settle();
    expect(f.tx.entry).toHaveBeenCalledWith(8);
    expect(f.service.yieldRun).toHaveBeenCalledWith(f.run, "Answer");
    expect(f.service.finish).toHaveBeenCalledWith("run", "completed", "Answer");
    expect(f.child.abort).not.toHaveBeenCalled();
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
    expect(f.states.at(-1)).toEqual({ status: "running", checkpoint: { phase: "report" } });
  });

  it("parks again when the committed submission is still pending", async () => {
    const f = fixture();
    await f.settle();
    expect(f.states.at(-1)).toEqual({ status: "sleeping", until: 11000, signals: [SubmissionSettled.key("assignment:run")], checkpoint: f.checkpoint });
    expect(f.service.finish).not.toHaveBeenCalled();
    expect(f.child.admit).not.toHaveBeenCalled();
    expect(f.wait).not.toHaveBeenCalled();
  });

  it("propagates settlement read errors without finishing the run", async () => {
    const f = fixture();
    const error = new Error("Read failed");
    f.tx.submission.mockRejectedValueOnce(error);
    await expect(f.settle()).rejects.toBe(error);
    expect(f.service.finish).not.toHaveBeenCalled();
  });

  it.each([[10, "10-second"], [60, "1-minute"], [900, "15-minute"]] as const)("reports the configured %s-second limit when the durable deadline wins", async (timeoutSeconds, timeLimit) => {
    const f = fixture();
    f.run.config.timeoutSeconds = timeoutSeconds;
    f.checkpoint.deadline = 1000 + timeoutSeconds * 1000;
    f.runtime.now.mockReturnValue(f.checkpoint.deadline);
    await f.settle();
    expect(f.child.abort).toHaveBeenCalledWith(context, { background: true });
    expect(f.service.stopGroup).toHaveBeenCalledWith("agent", "run");
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", `Run stopped after reaching its ${timeLimit} time limit. The agent had not finished.`);
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
  });

  it("does not accept an answer after the fixed deadline", async () => {
    const f = fixture();
    f.answer();
    f.runtime.now.mockReturnValue(11000);
    await f.settle();
    expect(f.child.abort).toHaveBeenCalledOnce();
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", expect.stringContaining("10-second time limit"));
    expect(f.service.yieldRun).not.toHaveBeenCalled();
  });

  it("accepts an on-time settlement signal after a late wake", async () => {
    const f = fixture();
    f.answer();
    const receipt = await f.tx.submission();
    f.runtime.readSignal.mockResolvedValue({ kind: "value", value: receipt! });
    f.runtime.now.mockReturnValue(12000);
    await f.settle();
    expect(f.runtime.readSignal).toHaveBeenCalledWith(SubmissionSettled, "assignment:run", context);
    expect(f.service.finish).toHaveBeenCalledWith("run", "completed", "Answer");
    expect(f.child.abort).not.toHaveBeenCalled();
  });

  it("rejects a late receipt when its durable signal expired", async () => {
    const f = fixture();
    f.answer();
    f.runtime.readSignal.mockResolvedValue({ kind: "expired" });
    await f.settle();
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", expect.stringContaining("10-second time limit"));
    expect(f.service.yieldRun).not.toHaveBeenCalled();
  });

  it("does not resume background work after an on-time answer wakes late", async () => {
    const f = fixture();
    f.answer();
    f.runtime.readSignal.mockResolvedValue({ kind: "value", value: (await f.tx.submission())! });
    f.runtime.now.mockReturnValue(12000);
    f.service.childRuns.mockResolvedValue([{ id: "child", status: "running", deliveredAt: null } as SubagentRun]);
    await f.settle();
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", "Assignment expired while waiting for background tasks. Existing exchange orders were not cancelled.");
    expect(f.service.yieldRun).not.toHaveBeenCalled();
    expect(f.service.stopGroup).toHaveBeenCalledWith("agent", "run");
  });

  it("does not admit an assignment whose deadline has passed", async () => {
    const f = fixture();
    f.runtime.now.mockReturnValue(11000);
    await f.execute();
    expect(f.child.admit).not.toHaveBeenCalled();
    expect(f.child.submit).not.toHaveBeenCalled();
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
    expect(f.child.abort).toHaveBeenCalledOnce();
  });

  it("reports a child timeout against the parent deadline", async () => {
    const f = fixture();
    f.run.parentRunId = "parent";
    f.runtime.now.mockReturnValue(11000);
    await f.settle();
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", "Background task stopped at the parent assignment's fixed deadline. Existing exchange orders were not cancelled.");
  });

  it("keeps a finished application run from accepting a late answer", async () => {
    const f = fixture();
    f.run.status = "cancelled";
    f.answer();
    await f.settle();
    expect(f.service.finish).not.toHaveBeenCalled();
    expect(f.states.at(-1)).toEqual({ status: "running", checkpoint: { phase: "report" } });
  });

  it("cancels an application run already marked settled", async () => {
    const f = fixture();
    f.run.phase = "settled";
    await f.settle();
    expect(f.child.abort).toHaveBeenCalledWith(context, { background: true });
    expect(f.service.stopGroup).toHaveBeenCalledWith("agent", "run");
    expect(f.service.finish).toHaveBeenCalledWith("run", "cancelled", expect.any(String));
  });

  it("reports an unanswered submission and stops its children", async () => {
    const f = fixture();
    f.tx.submission.mockResolvedValue({ id: 7, conversationId: 3, type: "input", status: "unanswered", reason: "aborted" } as SubmissionRecord);
    await f.settle();
    expect(f.service.stopGroup).toHaveBeenCalledWith("agent", "run");
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", "Assignment did not complete: aborted.");
  });

  it("yields the parent answer until all background children settle", async () => {
    const f = fixture();
    f.answer();
    f.service.yieldRun.mockResolvedValue([{ id: "child", taskId: 9 } as SubagentRun]);
    await f.settle();
    expect(f.states.at(-1)).toEqual({ status: "waiting", on: [9], policy: "allSettled", checkpoint: { phase: "resume", child: 3, reports: ["child"] } });
    expect(f.service.finish).not.toHaveBeenCalled();
  });

  it("preserves the resume checkpoint before admitting child reports", async () => {
    const f = fixture();
    const task = { id: 2, input: { runId: "run" }, state: { checkpoint: { phase: "resume", child: 3, reports: ["child"] } } } as Parameters<Runner["phases"]["resume"]>[0];
    await f.runner.phases.resume(task, f.runtime as unknown as Runtime, context);
    expect(f.service.settleChildren).toHaveBeenCalledWith("agent", "run");
    expect(f.states.at(-1)).toEqual({ status: "running", checkpoint: { phase: "execute", child: 3, reports: ["child"] } });
  });

  it("aborts the child from the durable settle checkpoint", async () => {
    const f = fixture();
    const task = { id: 2, input: { runId: "run" }, state: { checkpoint: f.checkpoint } } as Parameters<NonNullable<Runner["abort"]>>[0];
    await f.runner.abort!(task, f.runtime as unknown as Runtime, context);
    expect(f.child.abort).toHaveBeenCalledWith(context, { background: true });
    expect(f.service.stopGroup).toHaveBeenCalledWith("agent", "run");
    expect(f.service.finish).toHaveBeenCalledWith("run", "cancelled", expect.any(String));
    expect(f.states.at(-1)).toEqual({ status: "terminal", outcome: { status: "aborted" } });
  });

  it("keeps an existing unnotified receipt on the legacy compatibility path", async () => {
    const f = fixture();
    f.tx.submissionByRequest.mockResolvedValue({ id: 7, conversationId: 3, type: "input", status: "placed", entry: 1 } as SubmissionRecord);
    await f.execute();
    expect(f.tx.submissionByRequest).toHaveBeenCalledWith(3, "assignment:run");
    expect(f.states.at(-1)).toEqual({ status: "running", checkpoint: { ...f.checkpoint, legacy: true } });
  });

  it("settles a completed pre-upgrade receipt without a legacy wait", async () => {
    const f = fixture();
    f.answer();
    f.tx.submissionByRequest.mockResolvedValue(await f.tx.submission());
    await f.execute();
    expect(f.states.at(-1)).toEqual({ status: "running", checkpoint: f.checkpoint });
    await f.settle();
    expect(f.service.finish).toHaveBeenCalledWith("run", "completed", "Answer");
    expect(f.wait).not.toHaveBeenCalled();
  });

  it("disarms the legacy deadline after completion", async () => {
    const f = fixture();
    f.checkpoint.legacy = true;
    await f.settle();
    expect(f.child.submit).toHaveBeenCalledWith({ type: "input", content: "", requestId: "assignment:run" }, context);
    expect(f.runtime.setTimer).toHaveBeenCalledWith(expect.any(Function), 7000);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.service.finish).toHaveBeenCalledWith("run", "completed", "Answer");
  });

  it("disarms the legacy deadline when the submission wait rejects", async () => {
    const f = fixture();
    f.checkpoint.legacy = true;
    const error = new Error("Invocation ended");
    f.wait.mockRejectedValueOnce(error);
    await expect(f.settle()).rejects.toBe(error);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.service.finish).not.toHaveBeenCalled();
  });

  it("aborts an old unnotified submission when its legacy deadline wins", async () => {
    const f = fixture();
    f.checkpoint.legacy = true;
    f.wait.mockImplementationOnce(() => new Promise(() => {}));
    const settling = f.settle();
    await vi.waitFor(() => expect(f.runtime.setTimer).toHaveBeenCalledOnce());
    f.fire();
    await settling;
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.child.abort).toHaveBeenCalledWith(context, { background: true });
    expect(f.service.finish).toHaveBeenCalledWith("run", "failed", expect.stringContaining("10-second time limit"));
  });

  it("commits a durable report retry and returns without marking delivery", async () => {
    const f = fixture();
    const task = { id: 2, input: { runId: "run" }, state: { checkpoint: { phase: "report" } } } as Parameters<Runner["phases"]["report"]>[0];
    await f.runner.phases.report(task, f.runtime as unknown as Runtime, context);
    expect(f.runtime.sleepUntil).toHaveBeenCalledWith(34000, { phase: "report" }, context);
    expect(f.service.reported).not.toHaveBeenCalled();
    expect(f.runtime.commit).not.toHaveBeenCalled();
    expect(f.runtime.setTimer).not.toHaveBeenCalled();
  });
});
