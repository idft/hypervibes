// @vitest-environment jsdom
import { act } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { createTestQueryClient, withTestQueryClient } from "../test/query.js";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChat } from "../agents/agent-service.js";
import type { ModelChoice } from "../providers/provider-service.js";

const mocks = vi.hoisted(() => ({ compactAgentChat: vi.fn(), getAgentChatHistory: vi.fn(), markdownRender: vi.fn(), retryAgent: vi.fn(), resetAgentChat: vi.fn(), saveSubagentSection: vi.fn(), sendAgentMessage: vi.fn(), stopAgentChat: vi.fn() }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  const Markdown = actual.default;
  return { ...actual, default: (props: Parameters<typeof Markdown>[0]) => { mocks.markdownRender(); return <Markdown {...props} />; } };
});
vi.mock("../web/agents.js", () => mocks);
vi.mock("../web/subagents.js", () => ({ saveSubagentSection: mocks.saveSubagentSection }));
import { AgentChatPage as AgentChatPageComponent } from "./agent-chat-page.js";
import { AgentEventsProvider } from "./agent-events.js";

let queryClient: QueryClient;
const AgentChatPage = withTestQueryClient(AgentChatPageComponent, () => queryClient);
type ChatProps = Parameters<typeof AgentChatPageComponent>[0];
function ChatPage(props: ChatProps) {
  return <AgentEventsProvider agentId="agent-fixture"><AgentChatPage {...props} /></AgentEventsProvider>;
}
const topicsOf = (url: string) => new URL(url, "http://localhost").searchParams.get("topics");

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, ((event: { data: string }) => void)[]>();
  onerror: (() => void) | null = null;
  url: string;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }
  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
  error() { this.onerror?.(); }
  close() { this.closed = true; }
}
vi.stubGlobal("EventSource", FakeEventSource);

const initial: AgentChat = {
  agent: { id: "agent-fixture", name: "Research", userId: "owner", enabled: true, state: "ready", conversationId: 1, initialProvider: null, initialModelId: null, error: null, tradingAccountAddress: null, creationRequestId: "fixture", createdAt: 0, updatedAt: 0 },
  model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" }, configured: true, busy: false, queuedMessages: [], messages: [], partial: "",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, history: false, compacting: false,
};
const choice = (modelId: string, name: string, thinkingLevels: string[], contextWindow = 128_000): ModelChoice => ({
  provider: "opencode-go", modelId, name, providerName: "OpenCode", thinkingLevels, contextWindow, reasoning: thinkingLevels.length > 1, inputCost: 0.1, outputCost: 0.4,
});
const choices = [choice("deepseek-v4.1-flash", "DeepSeek Flash", ["", "low", "high"]), choice("gpt-test", "GPT Test", [])];
describe("Agent chat", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.resetAllMocks();
    queryClient = createTestQueryClient();
    FakeEventSource.instances = [];
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<ChatPage initial={initial} choices={choices} />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const current = () => FakeEventSource.instances.at(-1)!;
  async function type(text: string) {
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function submit() {
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  }
  it("disables chat and context actions when the agent is disabled while retaining history", async () => {
    await act(async () => current().emit("chat", { ...initial, agent: { ...initial.agent, enabled: false }, messages: [{ id: "saved", role: "assistant", text: "Saved history", failed: false }] }));
    expect(container.textContent).toContain("Agent disabled");
    expect(container.textContent).toContain("Saved history");
    expect(container.querySelector("textarea")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await submit();
    expect(mocks.sendAgentMessage).not.toHaveBeenCalled();
    for (const button of container.querySelectorAll("button")) if (["Compact", "Reset context"].includes(button.textContent ?? "")) expect(button.disabled).toBe(true);
  });

  it("subscribes once per agent and closes the stream on unmount", async () => {
    expect(topicsOf(current().url)).toBe("chat");
    expect(current().closed).toBe(false);
    await act(async () => root.unmount());
    expect(current().closed).toBe(true);
    root = createRoot(container);
  });
  it("renders escaped messages, model and an honest no-trading boundary", () => {
    const html = renderToStaticMarkup(<ChatPage initial={{ ...initial, messages: [{ id: "one", role: "assistant", text: "<script>bad()</script>", failed: false }] }} choices={choices} />);
    expect(html).toContain("DeepSeek Flash");
    expect(html).not.toContain("Enabled order tools");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });
  it("renders Markdown in saved user and assistant messages", async () => {
    await act(async () => current().emit("chat", { ...initial, messages: [
      { id: "user-markdown", role: "user", text: "**Review** this `position`", failed: false },
      { id: "assistant-markdown", role: "assistant", text: "## Findings\n\n- *Reduce* risk\n- ~~Old plan~~", failed: false },
    ] }));
    const articles = container.querySelectorAll('[aria-label="Conversation"] article');
    expect(articles[0]!.querySelector("strong")?.textContent).toBe("Review");
    expect(articles[0]!.querySelector("code")?.textContent).toBe("position");
    expect(articles[1]!.querySelector("h2")?.textContent).toBe("Assistant");
    expect([...articles[1]!.querySelectorAll("h2")].some((heading) => heading.textContent === "Findings")).toBe(true);
    expect(articles[1]!.querySelectorAll("li")).toHaveLength(2);
    expect(articles[1]!.querySelector("em")?.textContent).toBe("Reduce");
    expect(articles[1]!.querySelector("del")?.textContent).toBe("Old plan");
  });
  it("renders streamed Markdown updates, including incomplete syntax, then the saved reply", async () => {
    const conversation = container.querySelector('[aria-label="Conversation"]')!;
    await act(async () => current().emit("chat", { ...initial, busy: true, partial: "**Checking" }));
    expect(conversation.textContent).toContain("Checking");
    await act(async () => current().emit("chat", { ...initial, busy: true, partial: "**Checking** `ETH`\n\n```ts\nconst price =" }));
    expect(conversation.querySelector("strong")?.textContent).toBe("Checking");
    expect(conversation.querySelector("pre code")?.textContent).toContain("const price =");
    await act(async () => current().emit("chat", { ...initial, busy: true, partial: "**Checked** [market](https://example.com)" }));
    expect(conversation.querySelector("strong")?.textContent).toBe("Checked");
    expect(conversation.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(conversation.querySelector("pre")).toBeNull();
    await act(async () => current().emit("chat", { ...initial, messages: [{ id: "final-markdown", role: "assistant", text: "**Done**", failed: false }] }));
    expect(conversation.querySelectorAll("article")).toHaveLength(1);
    expect(conversation.querySelector("strong")?.textContent).toBe("Done");
    expect(conversation.textContent).not.toContain("Checked");
  });
  it("renders queued user Markdown without changing the queued source", async () => {
    const text = "**Next** check `BTC`\n\n- Review risk";
    await act(async () => current().emit("chat", { ...initial, busy: true, queuedMessages: [{ id: "queued-markdown", text }] }));
    const queued = container.querySelector('[aria-label="Conversation"] article:last-child')!;
    expect(queued.querySelector("strong")?.textContent).toBe("Next");
    expect(queued.querySelector("code")?.textContent).toBe("BTC");
    expect(queued.querySelector("li")?.textContent).toBe("Review risk");
    expect(queued.querySelector("[title]")?.getAttribute("title")).toBe(text);
    expect(queued.textContent).toContain("Queued");
  });
  it("does not reparse unchanged history, queued messages, or a partial reply while typing", async () => {
    const pushed: AgentChat = { ...initial, busy: true, partial: "**Live** reply", messages: [
      { id: "user", role: "user", text: "**Review** this market", failed: false },
      { id: "assistant", role: "assistant", text: "## Analysis\n\n| Coin | Price |\n| --- | --- |\n| BTC | $100 |", failed: false },
    ], queuedMessages: [{ id: "queued", text: "**Queued** question" }] };
    await act(async () => current().emit("chat", pushed));
    const renders = mocks.markdownRender.mock.calls.length;
    expect(renders).toBe(4);
    await type("D"); await type("Dr"); await type("Draft");
    expect(container.querySelector("textarea")!.value).toBe("Draft");
    expect(mocks.markdownRender).toHaveBeenCalledTimes(renders);
    // New snapshots can replace message objects without changing their text.
    await act(async () => current().emit("chat", { ...pushed, messages: pushed.messages.map((entry) => ({ ...entry })), partial: "**Updated** live reply" }));
    expect(mocks.markdownRender).toHaveBeenCalledTimes(renders + 1);
    expect(container.querySelector('[aria-label="Conversation"]')?.textContent).toContain("Updated live reply");
    await act(async () => current().emit("chat", { ...pushed, messages: [pushed.messages[0]!, { ...pushed.messages[1]!, text: "**Revised** analysis" }], partial: "**Updated** live reply" }));
    expect(mocks.markdownRender).toHaveBeenCalledTimes(renders + 2);
    expect(container.querySelector('[aria-label="Conversation"]')?.textContent).toContain("Revised analysis");
  });
  it("keeps Markdown source unchanged in the plain-text composer and submission", async () => {
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    const source = "  **Review** _ETH_\n\n- [market](https://example.com)\n\n```ts\nconst value = 1;\n```\n";
    await type(source);
    expect(container.querySelector("textarea")!.value).toBe(source);
    expect(container.querySelector("form strong")).toBeNull();
    expect(container.querySelector("[contenteditable]")).toBeNull();
    await submit();
    expect(mocks.sendAgentMessage).toHaveBeenCalledExactlyOnceWith({ data: { id: initial.agent.id, message: source, requestId: expect.any(String) } });
  });
  it("keeps system messages, failed replies and tool output plain", async () => {
    await act(async () => current().emit("chat", { ...initial, messages: [
      { id: "system-plain", role: "system", text: "**System**", failed: false },
      { id: "failed-plain", role: "assistant", text: "**Failure**", failed: true },
      { id: "tool-plain", role: "tool", text: "get_account", failed: false, tool: { id: "plain-call", name: "get_account", status: "done", output: "**Output**" } },
    ] }));
    const conversation = container.querySelector('[aria-label="Conversation"]')!;
    expect(conversation.textContent).toContain("**System**");
    expect(conversation.textContent).toContain("**Failure**");
    expect(conversation.textContent).toContain("**Output**");
    expect(conversation.querySelector("strong")).toBeNull();
  });
  it("uses a slim embedded conversation without the model, context, usage or management header", async () => {
    await act(async () => root.render(<ChatPage initial={initial} choices={choices} embedded />));
    expect(container.querySelector("header")).toBeNull();
    expect(container.querySelector("[aria-label='Choose model']")).toBeNull();
    expect(container.textContent).not.toContain("Total usage");
    expect(container.textContent).not.toContain("Main conversation");
    expect(container.textContent).not.toContain("Reset context");
    expect(container.textContent).not.toContain("Compact");
    expect(container.querySelector("textarea")!.placeholder).toBe("Ask about this chart");
    expect(container.querySelector("button[type=submit] svg")).not.toBeNull();
    expect(container.querySelector("button[type=submit]")!.getAttribute("aria-label")).toBe("Send message");
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    await type("What do you see?"); await submit();
    expect(mocks.sendAgentMessage).toHaveBeenCalledWith({ data: expect.objectContaining({ message: "What do you see?" }) });
    await act(async () => current().emit("chat", { ...initial, busy: true, partial: "Checking the chart" }));
    expect(container.textContent).toContain("Checking the chart"); expect(container.textContent).toContain("Stop response");
    expect(FakeEventSource.instances).toHaveLength(1);
    await act(async () => root.render(<ChatPage initial={initial} choices={choices} />));
    expect(container.querySelector("header")).not.toBeNull();
    expect(container.querySelector("[aria-label='Choose model']")).not.toBeNull();
  });
  it("applies pushed snapshots without polling requests", async () => {
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    await type("Hello");
    await submit();
    expect(mocks.sendAgentMessage).toHaveBeenCalledOnce();
    await act(async () => current().emit("chat", { ...initial, busy: true, partial: "A partial answer" }));
    expect(container.textContent).toContain("A partial answer");
    expect(container.textContent).toContain("Stop response");
    await act(async () => current().emit("chat", { ...initial, messages: [{ id: "one", role: "assistant", text: "Finished", failed: false }], busy: false }));
    expect(container.textContent).toContain("Finished");
    expect(container.textContent).toContain("Idle");
  });
  it("stops on a single Escape only while working, and preserves the draft", async () => {
    mocks.stopAgentChat.mockResolvedValue(undefined);
    const escape = (options: KeyboardEventInit = {}) => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options }));
    await act(async () => { escape(); });
    expect(mocks.stopAgentChat).not.toHaveBeenCalled();
    await type("Keep this draft");
    await act(async () => current().emit("chat", { ...initial, busy: true }));
    const stop = [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop response")!;
    expect(stop.className).not.toContain("text-red");
    expect(stop.getAttribute("aria-keyshortcuts")).toBe("Escape");
    await act(async () => { escape({ repeat: true }); escape({ isComposing: true }); });
    expect(mocks.stopAgentChat).not.toHaveBeenCalled();
    await act(async () => { escape(); });
    expect(mocks.stopAgentChat).toHaveBeenCalledExactlyOnceWith({ data: { id: initial.agent.id } });
    expect(container.querySelector("textarea")!.value).toBe("Keep this draft");
  });
  it("lets Escape dismiss dialogs without stopping the agent", async () => {
    await act(async () => current().emit("chat", { ...initial, busy: true }));
    const reset = [...container.querySelectorAll("button")].find((button) => button.textContent === "Reset context")!;
    await act(async () => reset.click());
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(mocks.stopAgentChat).not.toHaveBeenCalled();
  });
  it("renders collapsed tool calls between messages and preserves expansion on updates", async () => {
    const tool = { id: "call-1", name: "get_account", status: "running", arguments: '{"account":"test"}' };
    const snapshot: AgentChat = { ...initial, busy: true, messages: [
      { id: "1:0", role: "user", text: "Check my account", failed: false },
      { id: "2:0", role: "assistant", text: "Checking now", failed: false },
      { id: "tool:call-1", role: "tool", text: tool.name, failed: false, tool },
    ] };
    await act(async () => current().emit("chat", snapshot));
    const conversation = container.querySelector('[aria-label="Conversation"]')!;
    expect([...conversation.children].slice(0, 3).map((child) => child.tagName)).toEqual(["ARTICLE", "ARTICLE", "DETAILS"]);
    const details = conversation.querySelector("details")!;
    expect(details.open).toBe(false);
    await act(async () => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    await act(async () => current().emit("chat", { ...snapshot, busy: false, messages: [
      ...snapshot.messages.slice(0, 2),
      { ...snapshot.messages[2], tool: { ...tool, status: "done", output: "Account checked", durationMs: 20 } },
      { id: "4:0", role: "assistant", text: "Your account is ready", failed: false },
    ] }));
    expect(conversation.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("Account checked");
    expect(details.textContent).toContain(tool.arguments);
    expect([...conversation.children].map((child) => child.tagName)).toEqual(["ARTICLE", "ARTICLE", "DETAILS", "ARTICLE"]);
    expect(conversation.textContent).not.toContain("Tool activity");
  });
  it("reports stream failures and expired sessions without duplicating alerts", async () => {
    await act(async () => current().emit("unavailable", { message: "Chat stream interrupted. Reconnecting…" }));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Chat stream interrupted");
    await act(async () => current().emit("chat", initial));
    expect(container.querySelector("[role=alert]")).toBeNull();
    const location = window.location;
    vi.spyOn(window, "location", "get").mockReturnValue({ ...location, assign: vi.fn() } as unknown as Location);
    await act(async () => current().emit("unauthorized", { message: "Session ended" }));
    expect(window.location.assign).toHaveBeenCalledWith("/login");
    vi.restoreAllMocks();
    root = createRoot(container);
  });
  it("preserves the request ID after uncertain failure and prevents overlapping sends", async () => {
    let reject!: (error: Error) => void;
    mocks.sendAgentMessage.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await type("Hello");
    await submit();
    await submit();
    expect(mocks.sendAgentMessage).toHaveBeenCalledOnce();
    const first = mocks.sendAgentMessage.mock.calls[0]![0];
    expect(first.data.message).toBe("Hello");
    await act(async () => reject(new Error("network failure")));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("network failure");
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    await submit();
    expect(mocks.sendAgentMessage.mock.calls[1]![0]).toEqual(first);
    expect(container.querySelector("textarea")!.value).toBe("");
  });
  it("shows the title once and changes the model from the header picker", async () => {
    const header = () => container.querySelector("header")!;
    expect(header().textContent.match(/Main conversation/g)?.length).toBe(1);
    expect(container.textContent).not.toContain("Context reset");
    expect(container.textContent).not.toContain("New chat");
    expect(header().querySelectorAll("button").length).toBe(3);
    const trigger = header().querySelector('button[aria-label="Choose model"]') as HTMLButtonElement;
    expect(trigger.textContent).toContain("DeepSeek Flash");
    await act(async () => current().emit("chat", { ...initial, thinkingLevel: "high" }));
    expect(trigger.textContent).toContain("Thinking: high");
    await act(async () => { trigger.click(); });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("GPT Test");
    await act(async () => {
      const radio = [...dialog.querySelectorAll<HTMLInputElement>("input[name=model]")].find((input) => input.closest("label")!.textContent!.includes("GPT Test"))!;
      radio.click();
    });
    mocks.saveSubagentSection.mockResolvedValueOnce({ id: "main:agent-fixture" });
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Apply")!.click(); });
    await act(async () => {});
    expect(mocks.saveSubagentSection).toHaveBeenCalledWith({ data: { agentId: "agent-fixture", id: "main:agent-fixture", section: "model", settings: { provider: "opencode-go", modelId: "gpt-test", thinkingLevel: "" } } });
    expect(document.querySelector("dialog")).toBeNull();
    // A new model is ready for typing: focus returns to the composer.
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });
  it("disables the model picker while the orchestrator is working", async () => {
    await act(async () => current().emit("chat", { ...initial, busy: true, queuedMessages: [{ id: "inbox:1", text: "Follow up" }] }));
    const trigger = container.querySelector('button[aria-label="Choose model"]') as HTMLButtonElement;
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.title).toContain("Stop or finish queued work");
  });
  it("disables chat when credentials are missing", async () => {
    await act(async () => root.render(<ChatPage initial={{ ...initial, configured: false }} choices={choices} key="unconfigured" />));
    await type("Hello");
    expect(container.textContent).toContain("Reconnect this Agent’s provider");
    expect(container.querySelector("form button")!.hasAttribute("disabled")).toBe(true);
  });
  it("sends on Enter and keeps Shift+Enter as a newline", async () => {
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    const textarea = () => container.querySelector("textarea")!;
    const key = (options: KeyboardEventInit) => textarea().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options }));
    await type("Hello");
    await act(async () => { key({ key: "Enter", shiftKey: true }); });
    expect(mocks.sendAgentMessage).not.toHaveBeenCalled();
    await act(async () => { expect(key({ key: "Enter" })).toBe(false); });
    await act(async () => {});
    expect(mocks.sendAgentMessage).toHaveBeenCalledOnce();
    expect(textarea().value).toBe("");
  });
  it("renders the context meter and conversation token totals", () => {
    const html = renderToStaticMarkup(<ChatPage initial={{
      ...initial,
      context: { tokens: 38_000, window: 200_000 },
      usage: { input: 12_400, output: 3_100, cacheRead: 800, cacheWrite: 0, cost: 0.0042 },
    }} choices={choices} />);
    expect(html).toContain("19%");
    expect(html).toContain("38K / 200K tokens");
    expect(html).toContain("Total usage: 12.4K in · 3.1K out · $0.0042");
    expect(html).toContain("Lifetime conversation usage, including before context resets");
  });
  it("requires confirmation before resetting context, explains what is preserved, and can compact", async () => {
    mocks.resetAgentChat.mockResolvedValue(undefined);
    mocks.compactAgentChat.mockResolvedValue({});
    const buttons = () => [...container.querySelectorAll("header button")] as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
    const [, compactButton, resetButton] = buttons();
    await act(async () => { compactButton.click(); });
    expect(mocks.compactAgentChat).toHaveBeenCalledOnce();
    expect(resetButton.textContent).toBe("Reset context");
    await act(async () => { resetButton.click(); });
    expect(mocks.resetAgentChat).not.toHaveBeenCalled();
    expect(resetButton.textContent).toBe("Reset context");
    expect(resetButton.getAttribute("aria-haspopup")).toBe("dialog");
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Reset context?");
    const explanation = document.getElementById(dialog.getAttribute("aria-describedby")!);
    expect(explanation?.textContent).toContain("Earlier messages remain available");
    expect(explanation?.textContent).toContain("Accounts, orders, and agent configuration are unchanged");
    await act(async () => { [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Reset context")!.click(); });
    expect(mocks.resetAgentChat).toHaveBeenCalledWith({ data: { id: initial.agent.id } });
    expect(resetButton.textContent).toBe("Reset context");
    expect(container.querySelector("dialog")).toBeNull();
    // A fresh context is ready for typing: focus returns to the composer.
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });
  it("cancels context reset with Cancel or Escape without making a request", async () => {
    const resetButton = [...container.querySelectorAll("header button")].find((button) => button.textContent === "Reset context") as HTMLButtonElement;
    await act(async () => { resetButton.click(); });
    const dialog = container.querySelector("dialog")!;
    const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    expect(document.activeElement).toBe(cancel);
    await act(async () => { cancel.click(); });
    expect(container.querySelector("dialog")).toBeNull();
    expect(dialog.open).toBe(false);
    await act(async () => { resetButton.click(); });
    await act(async () => { container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(container.querySelector("dialog")).toBeNull();
    expect(mocks.resetAgentChat).not.toHaveBeenCalled();
    expect(resetButton.textContent).toBe("Reset context");
  });
  it("shows the history control only when earlier messages exist", async () => {
    expect(container.textContent).not.toContain("Load earlier messages");
    await act(async () => current().emit("chat", { ...initial, history: true }));
    expect(container.textContent).toContain("Load earlier messages");
    await act(async () => current().emit("chat", initial));
    expect(container.textContent).not.toContain("Load earlier messages");
  });
  it("loads older transcript pages when scrolled to the top", async () => {
    mocks.getAgentChatHistory.mockResolvedValue({ messages: [
      { id: "old:1", role: "user", text: "First ever", failed: false },
      { id: "old:2", role: "assistant", text: "Ancient reply", failed: false },
    ], before: 2, more: false });
    await act(async () => container.querySelector("[aria-label=Conversation]")!.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(mocks.getAgentChatHistory).toHaveBeenCalledWith({ data: { id: "agent-fixture", before: undefined } });
    expect(container.textContent).toContain("First ever");
    expect(container.textContent).toContain("Ancient reply");
    expect(container.textContent).not.toContain("Load earlier messages");
    expect(container.textContent).not.toContain("Loading earlier messages…");
  });
  it("drops loaded history on context reset and explains how to view messages before reset", async () => {
    mocks.getAgentChatHistory.mockResolvedValue({ messages: [
      { id: "old:1", role: "user", text: "From the old session", failed: false },
    ], before: 5, more: false });
    await act(async () => container.querySelector("[aria-label=Conversation]")!.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(container.textContent).toContain("From the old session");
    await act(async () => current().emit("chat", {
      ...initial,
      history: true,
      messages: [{ id: "reset:9", role: "system", text: "Context reset", failed: false, marker: "reset" }, { id: "10:0", role: "assistant", text: "Fresh context", failed: false }],
    }));
    expect(container.textContent).not.toContain("From the old session");
    expect(container.textContent).toContain("Context reset");
    expect(container.textContent).toContain("Fresh context");
    expect(container.textContent).toContain("View messages before reset");
    expect(container.textContent).not.toContain("Load earlier messages");
  });
  it("loads pre-reset messages without scrolling and preserves them across snapshots", async () => {
    const reset: AgentChat = { ...initial, history: true, messages: [{ id: "reset:9", role: "system", text: "Context reset", failed: false, marker: "reset" }], usage: { ...initial.usage, input: 28000, output: 3800 } };
    await act(async () => current().emit("chat", reset));
    mocks.getAgentChatHistory.mockResolvedValue({ messages: [{ id: "1:0", role: "user", text: "Before reset", failed: false }, ...reset.messages], before: 1, more: false });
    const historyButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "View messages before reset")!;
    await act(async () => { historyButton.click(); });
    expect(mocks.getAgentChatHistory).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Before reset");
    expect(container.textContent?.match(/Context reset/g)).toHaveLength(1);
    await act(async () => current().emit("chat", { ...reset, busy: true, partial: "Working" }));
    expect(container.textContent).toContain("Before reset");
    expect(container.textContent).toContain("Total usage: 28K in · 3.8K out");
    expect(container.textContent).not.toContain("View messages before reset");
    await act(async () => container.querySelector("[aria-label=Conversation]")!.dispatchEvent(new Event("scroll")));
    expect(mocks.getAgentChatHistory).toHaveBeenCalledOnce();
  });
  it("ignores an in-flight history page after another context reset", async () => {
    const reset: AgentChat = { ...initial, history: true, messages: [{ id: "reset:9", role: "system", text: "Context reset", failed: false, marker: "reset" }] };
    await act(async () => current().emit("chat", reset));
    let resolve!: (value: unknown) => void;
    mocks.getAgentChatHistory.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "View messages before reset")!.click(); });
    expect(container.textContent).toContain("Loading earlier messages…");
    await act(async () => current().emit("chat", { ...reset, messages: [{ ...reset.messages[0]!, id: "reset:20" }] }));
    // The new context must not dedupe against the old context's pending query.
    mocks.getAgentChatHistory.mockResolvedValueOnce({ messages: [{ id: "10:0", role: "user", text: "Current context history", failed: false }], before: 10, more: false });
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "View messages before reset")!.click(); });
    expect(mocks.getAgentChatHistory).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Current context history");
    await act(async () => { resolve({ messages: [{ id: "1:0", role: "user", text: "Stale page", failed: false }], before: 1, more: false }); });
    expect(container.textContent).not.toContain("Stale page");
    expect(container.textContent).toContain("Current context history");
  });
  it("allows retrying history after a network failure", async () => {
    await act(async () => current().emit("chat", { ...initial, history: true }));
    mocks.getAgentChatHistory.mockRejectedValueOnce(new Error("offline"));
    const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Load earlier messages")!;
    await act(async () => { button.click(); });
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Unable to load earlier messages");
    expect(button.disabled).toBe(false);
    mocks.getAgentChatHistory.mockResolvedValueOnce({ messages: [{ id: "1:0", role: "user", text: "Recovered history", failed: false }], before: 1, more: false });
    await act(async () => { button.click(); });
    expect(container.textContent).toContain("Recovered history");
    expect(container.querySelector("[role=alert]")).toBeNull();
  });
  it("restores composer focus after a send so chatting stays hands-on-keyboard", async () => {
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    const textarea = () => container.querySelector("textarea")!;
    expect(document.activeElement).toBe(textarea());
    await act(async () => { (document.activeElement as HTMLElement).blur(); });
    await type("Hello");
    await submit();
    await act(async () => {});
    expect(mocks.sendAgentMessage).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(textarea());
  });
  it("renders queued messages as bubbles below the streaming response", async () => {
    await act(async () => current().emit("chat", {
      ...initial,
      busy: true,
      partial: "Still streaming…",
      queuedMessages: [{ id: "inbox:1", text: "Follow up question" }, { id: "inbox:2", text: "And another thing" }],
    }));
    expect(container.textContent).toContain("Still streaming…");
    expect(container.textContent).toContain("Follow up question");
    expect(container.textContent).toContain("And another thing");
    expect(container.textContent).toContain("2 queued");
    expect(container.textContent).toContain("Queued · sent when the response finishes");
  });
  it("explains when there is nothing to compact", async () => {
    mocks.compactAgentChat.mockResolvedValue({ message: "Nothing to compact yet — the recent conversation still fits within the context window." });
    const compactButton = container.querySelectorAll("header button")[1] as HTMLButtonElement;
    await act(async () => { compactButton.click(); });
    expect(container.textContent).toContain("Nothing to compact yet — the recent conversation still fits within the context window.");
    // A compaction marker arriving in the transcript answers an ongoing compaction.
    await act(async () => current().emit("chat", { ...initial, messages: [{ id: "compaction:5", role: "system", text: "Earlier messages were compacted into a summary", failed: false, marker: "compaction" }] }));
    expect(container.textContent).not.toContain("Nothing to compact yet");
  });
  it("disables chart images for text-only models and freezes supported image/context across uncertain retries", async () => {
    localStorage.clear();
    const chart = { layoutId: crypto.randomUUID(), revision: 7, capturedAt: Date.now(), status: "live" as const, range: { from: 3600, to: 7200 }, candles: [], image: "png-fixture" };
    const capture = vi.fn().mockResolvedValue(chart);
    const props = { label: "BTC study · BTC · 1h", disabled: false, capture };
    await act(async () => root.render(<ChatPage initial={initial} choices={choices} embedded chartContext={props} />));
    const checkbox = () => container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(checkbox().disabled).toBe(true);
    await act(async () => current().emit("chat", { ...initial, supportsImages: true }));
    await act(async () => checkbox().click());
    mocks.sendAgentMessage.mockRejectedValueOnce(new Error("network failure"));
    await type("Explain this"); await submit();
    expect(capture).toHaveBeenCalledWith(true);
    expect(checkbox().disabled).toBe(true);
    const first = mocks.sendAgentMessage.mock.calls[0]![0];
    expect(first.data.chart).toEqual(chart);
    expect(container.textContent).toContain("Retries reuse the captured chart");
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    await submit();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.sendAgentMessage.mock.calls[1]![0]).toEqual(first);
    expect(container.querySelector("textarea")!.value).toBe("");
  });
  it("reports screenshot capture errors without submitting and preserves text typed during capture", async () => {
    const capture = vi.fn().mockRejectedValueOnce(new Error("Wait for chart candles"));
    await act(async () => root.render(<ChatPage initial={initial} choices={choices} embedded chartContext={{ label: "BTC", disabled: false, capture }} />));
    await type("Explain this"); await submit();
    expect(container.querySelector("[role=alert]")!.textContent).toContain("Wait for chart candles");
    expect(mocks.sendAgentMessage).not.toHaveBeenCalled();
    let release!: (value: unknown) => void;
    capture.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    mocks.sendAgentMessage.mockResolvedValue({ submissionId: 1 });
    await submit();
    await type("My next message");
    await act(async () => release({ layoutId: crypto.randomUUID(), revision: 0, capturedAt: Date.now(), status: "live", range: { from: 1, to: 2 }, candles: [] }));
    expect(mocks.sendAgentMessage.mock.calls[0]![0].data.message).toBe("Explain this");
    expect(container.querySelector("textarea")!.value).toBe("My next message");
  });
  it("shows live compaction status", async () => {
    await act(async () => current().emit("chat", { ...initial, compacting: true, compactionError: "Summarization failed: model unavailable" }));
    expect(container.textContent).toContain("Compacting…");
    expect(container.textContent).toContain("Compaction failed: Summarization failed: model unavailable");
    const compactButton = container.querySelectorAll("header button")[1] as HTMLButtonElement;
    expect(compactButton.hasAttribute("disabled")).toBe(true);
  });
});