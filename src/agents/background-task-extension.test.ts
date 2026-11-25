import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import type { SubagentRun } from "../db/subagent-schema.js";
import type { MemoryActor } from "../memory/operations.js";
import type { BackgroundTaskOperations } from "./background-task-contracts.js";
import { createBackgroundTaskExtension } from "./background-task-extension.js";
import type { ExecutionContextService } from "./execution-context.js";

function fixture() {
  const actor: MemoryActor = { agentId: "agent", subagentId: "worker", userId: null, runId: "parent", conversationId: 100, toolTaskId: 42 };
  const child = { id: "child", parentRunId: "parent", childLabel: "BTC", status: "queued", deadlineAt: 12345 } as SubagentRun;
  const service: BackgroundTaskOperations = { start: vi.fn(async () => child), stopChild: vi.fn(async () => ({ ...child, status: "cancelled" as const })) };
  const resolve = vi.fn(async () => ({ actor, config: {} }));
  const execution = { resolve } as unknown as ExecutionContextService;
  const extension = createBackgroundTaskExtension(service, "agent", execution);
  const api = { taskId: 42, conversationId: 100, details: vi.fn(async () => {}) } as unknown as ToolExecutionApi;
  const tool = (name: string) => extension.tools!.find((tool) => tool.name === name)! as ToolRegistration;
  return { actor, child, service, resolve, api, tool };
}
describe("background task extension identity", () => {
  it("resolves the trusted executing actor for start and stores the child run detail", async () => {
    const f = fixture();
    const args = { label: "BTC", task: "Evaluate BTC", instrument: "BTC" };
    const result = await f.tool("start_background_task").execute(args, f.api, context);
    expect(f.resolve).toHaveBeenCalledWith("agent", f.api, context);
    expect(f.service.start).toHaveBeenCalledWith("agent", args, { actor: f.actor }, context.abortSignal);
    expect(f.api.details).toHaveBeenCalledWith({ runId: "child" }, context);
    expect(JSON.stringify(result)).toContain("child");
  });
  it("resolves the trusted executing actor for stop rather than accepting caller identity", async () => {
    const f = fixture();
    await f.tool("stop_background_task").execute({ run_id: "child" }, f.api, context);
    expect(f.resolve).toHaveBeenCalledWith("agent", f.api, context);
    expect(f.service.stopChild).toHaveBeenCalledWith("agent", "child", f.actor, context.abortSignal);
    expect(f.api.details).toHaveBeenCalledWith({ runId: "child" }, context);
  });
  it.each(["start_background_task", "stop_background_task"])("does not call the service when %s identity resolution fails", async (name) => {
    const f = fixture();
    f.resolve.mockRejectedValueOnce(new Error("Unverified execution"));
    await expect(f.tool(name).execute({ label: "BTC", task: "Evaluate", run_id: "child" }, f.api, context)).rejects.toThrow("Unverified execution");
    expect(f.service.start).not.toHaveBeenCalled();
    expect(f.service.stopChild).not.toHaveBeenCalled();
  });
});
