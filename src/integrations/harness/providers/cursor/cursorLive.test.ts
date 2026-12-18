import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number) => void) | undefined;

vi.mock("../../core/child", () => ({
  resolveCursorBinary: async () => ({ path: "/fake/cursor-agent" }),
  spawnChild: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (value: string) => void,
    exit: (code: number) => void,
  ) => {
    onLine = line;
    onExit = exit;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
  },
}));

const stores = vi.hoisted(() => ({ tools: vi.fn(), subagents: vi.fn() }));
vi.mock("./cursorStore", () => ({
  readStoredCursorToolCalls: stores.tools,
  readStoredCursorSubagentRuns: stores.subagents,
}));

const {
  sendCursorTurn,
  cancelCursorTurn,
  stopCursorSession,
  __cursorTestReset,
} = await import("./cursor");
import type { HarnessEvent } from "../../core/types";
import { newSession } from "../../../../features/sessions/model/session";
import { applyHarnessEvent } from "../../core/apply";

function parse() {
  return sent.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function notify(method: string, params: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", method, params }));
}

function request(id: number, method: string, params: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
}

const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(parse())}`,
  );
};

function outboundRequest(method: string) {
  return parse().find((message) => message.method === method);
}

function outboundRequests(method: string) {
  return parse().filter((message) => message.method === method);
}

/** Confirms the model selection that opens every turn. */
async function confirmModel(nth = 1) {
  await waitFor(
    () => outboundRequests("session/set_config_option").length >= nth,
    `model selection ${nth}`,
  );
  const select = outboundRequests("session/set_config_option")[nth - 1]!;
  expect(select.params).toMatchObject({
    configId: "model",
    value: "composer-2.5",
  });
  reply(select.id as number, {});
}

async function startTurn(sessionId: string) {
  const events: HarnessEvent[] = [];
  const turn = sendCursorTurn({
    sessionId,
    cwd: "/repo",
    model: "cursor:composer-2.5",
    modelSettings: {},
    runtimeMode: "supervised",
    text: "explore the codebase",
    attachments: [],
    onEvent: (event) => events.push(event),
  });

  await waitFor(() => !!outboundRequest("initialize"), "initialize");
  reply(outboundRequest("initialize")!.id as number, {});

  await waitFor(() => !!outboundRequest("authenticate"), "authenticate");
  reply(outboundRequest("authenticate")!.id as number, {});

  await waitFor(() => !!outboundRequest("session/new"), "session/new");
  reply(outboundRequest("session/new")!.id as number, {
    sessionId: "cursor_1",
    configOptions: [
      {
        id: "model",
        category: "model",
        currentValue: "composer-2.5",
      },
    ],
  });
  await confirmModel();

  await waitFor(() => !!outboundRequest("session/prompt"), "session/prompt");
  const promptId = outboundRequest("session/prompt")!.id as number;
  return { events, promptId, turn };
}

function emitAgentStart() {
  notify("session/update", {
    sessionId: "cursor_1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call_agent",
      title: "Task: Explore auth",
      kind: "other",
      status: "pending",
      rawInput: {
        _toolName: "task",
        description: "Explore auth",
        subagentType: "explore",
      },
    },
  });
}

function agentEvents(events: HarnessEvent[]) {
  return events.filter(
    (event) => event.type === "tool.updated" && event.callId === "call_agent",
  );
}

beforeEach(() => {
  stores.tools.mockReset().mockResolvedValue([]);
  stores.subagents.mockReset().mockResolvedValue([]);
  sent.length = 0;
  onLine = undefined;
  __cursorTestReset();
});

afterEach(async () => {
  await stopCursorSession("cursor-live");
  __cursorTestReset();
});

describe("cursor background subagents", () => {
  it("recovers native child steps without parent-attributed ACP events and enriches foreground names", async () => {
    const run = {
      agentId: "child_1",
      toolCallId: "call_agent",
      revision: "12",
      prompt:
        "Perform a read-only, defect-first code review of ACP routing in /repo.",
      steps: [
        { id: "child_1:blob:0", kind: "message", text: "Checking routing." },
        {
          id: "child_1:tool:read",
          kind: "tool",
          text: "",
          toolName: "Read",
          args: { path: "/repo/acp.ts" },
          status: "completed",
          output: "export const route = true;",
        },
      ],
    };
    stores.subagents.mockResolvedValue([run]);
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Task: Subagent task",
        kind: "other",
        status: "pending",
        rawInput: { _toolName: "task" },
      },
    });
    expect(agentEvents(events).at(-1)).toMatchObject({ title: "Subagent" });
    await waitFor(
      () => events.some((event) => event.type === "agent.step"),
      "stored child steps",
    );
    expect(stores.subagents).toHaveBeenCalledWith(
      "cursor_1",
      ["call_agent"],
      expect.any(Object),
    );
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_agent",
        status: "completed",
      },
    });
    request(101, "cursor/task", {
      toolCallId: "call_agent",
      agentId: "child_1",
      description: "Review ACP routing",
      durationMs: 25,
    });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    const session = events.reduce(
      applyHarnessEvent,
      newSession("cursor", "/repo"),
    );
    const row = session.blocks.find(
      (block) => block.tool?.callId === "call_agent",
    )!;
    expect(row.text).toBe("Review ACP routing");
    expect(row.tool?.status).toBe("completed");
    expect(row.agentRun?.name).toBe("Review ACP routing");
    expect(row.agentRun?.steps).toHaveLength(2);
    expect(row.agentRun?.steps[1]).toMatchObject({
      toolKind: "read",
      status: "completed",
      preview: { path: "/repo/acp.ts" },
    });
    expect(
      session.blocks.filter((block) => block.role === "assistant"),
    ).toEqual([]);
    expect(stores.subagents.mock.calls.at(-1)?.[2]).toEqual({ child_1: "12" });
  });

  it("keeps a task description received before its placeholder tool row", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("cursor/task", {
      toolCallId: "call_agent",
      description: "Review UI events",
      agentId: "child_1",
    });
    notify("session/update", {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Task: Subagent task",
        rawInput: { _toolName: "task" },
        status: "in_progress",
      },
    });
    expect(agentEvents(events).at(-1)).toMatchObject({
      title: "Review UI events",
    });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it.each(["cancel", "stop", "exit"])(
    "ignores an in-flight child read after %s",
    async (action) => {
      let resolve!: (runs: unknown[]) => void;
      stores.subagents.mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const { events, promptId, turn } = await startTurn("cursor-live");
      emitAgentStart();
      await waitFor(() => !!resolve, "child read");
      if (action === "cancel") await cancelCursorTurn("cursor-live");
      else if (action === "stop") await stopCursorSession("cursor-live");
      else onExit!(1);
      const count = events.length;
      resolve([
        {
          agentId: "child_1",
          toolCallId: "call_agent",
          revision: "1",
          steps: [{ id: "late", kind: "message", text: "Late result" }],
        },
      ]);
      // A stopped ACP client rejects its prompt; cancellation still receives a reply.
      if (action === "cancel") reply(promptId, { stopReason: "cancelled" });
      await turn.catch(() => undefined);
      await new Promise((done) => setTimeout(done, 5));
      expect(
        events
          .slice(count)
          .some(
            (event) =>
              event.type === "agent.step" || event.type === "message.completed",
          ),
      ).toBe(false);
    },
  );

  it("routes attributed child work to its row and leaves parent narration separate", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    const meta = { parentToolCallId: "call_agent" };
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "agent_message_chunk",
        _meta: meta,
        content: { type: "text", text: "Child narration" },
      },
    });
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        _meta: meta,
        toolCallId: "child_read",
        title: "Read auth.ts",
        kind: "read",
        status: "in_progress",
      },
    });
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "child_read",
        status: "completed",
      },
    });
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Parent narration" },
      },
    });
    expect(events.filter((event) => event.type === "message.delta")).toEqual([
      { type: "message.delta", text: "Parent narration" },
    ]);
    expect(events.filter((event) => event.type === "agent.step")).toEqual([
      expect.objectContaining({
        callId: "call_agent",
        kind: "message",
        text: "Child narration",
      }),
      expect.objectContaining({
        callId: "call_agent",
        stepId: "tool:child_read",
        status: "in_progress",
      }),
      expect.objectContaining({
        callId: "call_agent",
        stepId: "tool:child_read",
        status: "completed",
      }),
    ]);
    expect(
      events.some(
        (event) =>
          event.type === "tool.updated" && event.callId === "child_read",
      ),
    ).toBe(false);
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("keeps a failed child tool's error text on its step", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    const meta = { parentToolCallId: "call_agent" };
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        _meta: meta,
        toolCallId: "child_bash",
        title: "npm test",
        kind: "execute",
        status: "in_progress",
      },
    });
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "child_bash",
        status: "failed",
        content: [{ type: "text", text: "Tests failed: assertion error" }],
      },
    });
    expect(
      events.filter((event) => event.type === "agent.step").at(-1),
    ).toMatchObject({
      callId: "call_agent",
      stepId: "tool:child_bash",
      status: "failed",
      detail: "Tests failed: assertion error",
    });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("does not pass a child tool's command off as its error output", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    const meta = { parentToolCallId: "call_agent" };
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        _meta: meta,
        toolCallId: "child_bash",
        title: "npm test",
        kind: "execute",
        rawInput: { command: "npm test" },
        status: "in_progress",
      },
    });
    // Failed with nothing to say, but the update still carries the call: the
    // command is the title, not the reason it failed.
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "child_bash",
        status: "failed",
        rawInput: { command: "npm test" },
      },
    });
    const step = events
      .filter((event) => event.type === "agent.step")
      .at(-1);
    expect(step).toMatchObject({
      callId: "call_agent",
      stepId: "tool:child_bash",
      status: "failed",
    });
    expect(step).not.toHaveProperty("detail");
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("emits request-shaped Cursor todo updates as structured task lists", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    request(71, "cursor/update_todos", {
      toolCallId: "call_todos",
      todos: [
        { content: "Inspect", status: "completed" },
        { content: "Implement", status: "in_progress" },
      ],
    });
    expect(events.at(-1)).toEqual({
      type: "tasks.updated",
      items: [
        { text: "Inspect", status: "completed" },
        { text: "Implement", status: "in_progress" },
      ],
    });
    await waitFor(
      () => parse().some((message) => message.id === 71 && "result" in message),
      "cursor/update_todos response",
    );
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("keeps notification-shaped Cursor todo updates compatible", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("_cursor/update_todos", {
      todos: [{ content: "Inspect", status: "pending" }],
    });
    expect(events.at(-1)).toEqual({
      type: "tasks.updated",
      items: [{ text: "Inspect", status: "pending" }],
    });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("preserves Cursor's partial-update signal and task identities", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    request(72, "cursor/update_todos", {
      toolCallId: "call_todos",
      merge: true,
      todos: [
        { id: "2", content: "Implementing the fix", status: "completed" },
      ],
    });
    expect(events.at(-1)).toEqual({
      type: "tasks.updated",
      merge: true,
      items: [
        {
          id: "2",
          text: "Implementing the fix",
          status: "completed",
        },
      ],
    });
    await waitFor(
      () => parse().some((message) => message.id === 72 && "result" in message),
      "partial cursor/update_todos response",
    );
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("marks Cursor's redundant todo tool call as internal task activity", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_todos",
        title: "Update TODOs",
        kind: "other",
        status: "pending",
        rawInput: { _toolName: "updateTodos", todos: [] },
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "tool.updated",
      callId: "call_todos",
      kind: "tasks",
    });
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_todos",
        kind: "other",
        status: "completed",
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "tool.updated",
      callId: "call_todos",
      kind: "tasks",
      status: "completed",
    });
    reply(promptId, { stopReason: "end_turn" });
    await turn;
  });

  it("keeps an ACP background task active until the prompt completes", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    let settled = false;
    void turn.then(() => {
      settled = true;
    });

    emitAgentStart();
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_agent",
        status: "completed",
        rawOutput: { isBackground: true },
      },
    });

    expect(agentEvents(events).at(-1)).toMatchObject({
      type: "tool.updated",
      title: "Explore auth",
      kind: "agent",
      status: "in_progress",
    });
    expect(settled).toBe(false);
    expect(events.some((event) => event.type === "message.completed")).toBe(
      false,
    );

    reply(promptId, { stopReason: "end_turn" });
    await turn;

    expect(agentEvents(events).at(-1)).toMatchObject({
      type: "tool.updated",
      kind: "agent",
      status: "completed",
    });
    expect(settled).toBe(true);
    expect(events.some((event) => event.type === "message.completed")).toBe(
      true,
    );
  });

  it("uses Cursor's task request when raw ACP output omits the background flag", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_agent",
        status: "completed",
      },
    });
    request(99, "cursor/task", {
      toolCallId: "call_agent",
      description: "Explore auth",
      subagentType: "explore",
      agentId: "child_1",
    });

    expect(agentEvents(events).at(-1)).toMatchObject({
      type: "tool.updated",
      title: "Explore auth",
      kind: "agent",
      status: "in_progress",
      detail: "explore subagent",
    });
    await waitFor(
      () => parse().some((message) => message.id === 99 && "result" in message),
      "cursor/task response",
    );

    reply(promptId, { stopReason: "end_turn" });
    await turn;
    expect(agentEvents(events).at(-1)).toMatchObject({ status: "completed" });
  });

  it("does not reopen a foreground task after Cursor reports its duration", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_agent",
        status: "completed",
        rawOutput: { isBackground: false, durationMs: 25 },
      },
    });
    request(100, "cursor/task", {
      toolCallId: "call_agent",
      description: "Explore auth",
      subagentType: "explore",
      agentId: "child_1",
      durationMs: 25,
    });

    expect(agentEvents(events).at(-1)).toMatchObject({
      type: "tool.updated",
      kind: "agent",
      status: "completed",
    });

    reply(promptId, { stopReason: "end_turn" });
    await turn;
    expect(agentEvents(events).at(-1)).toMatchObject({ status: "completed" });
  });
});

function fail(id: number, message: string) {
  onLine!(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message } }),
  );
}

function blockedErrors(events: HarnessEvent[]) {
  return events.filter(
    (event) => event.type === "session.error" && /blocked/.test(event.message),
  );
}

describe("cursor model policy", () => {
  it("never prompts when Cursor refuses both ways to switch the model", async () => {
    const turn = sendCursorTurn({
      sessionId: "cursor-live",
      cwd: "/repo",
      model: "cursor:composer-2.5",
      modelSettings: {},
      runtimeMode: "supervised",
      text: "explore the codebase",
      attachments: [],
      onEvent: () => undefined,
    });
    const settled = turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
    await waitFor(() => !!outboundRequest("initialize"), "initialize");
    reply(outboundRequest("initialize")!.id as number, {});
    await waitFor(() => !!outboundRequest("authenticate"), "authenticate");
    reply(outboundRequest("authenticate")!.id as number, {});
    await waitFor(() => !!outboundRequest("session/new"), "session/new");
    // A resumed session still on a model Monocode does not allow.
    reply(outboundRequest("session/new")!.id as number, {
      sessionId: "cursor_1",
      configOptions: [
        { id: "model", category: "model", currentValue: "claude-opus-5" },
      ],
    });
    await waitFor(
      () => !!outboundRequest("session/set_config_option"),
      "set_config_option",
    );
    fail(outboundRequest("session/set_config_option")!.id as number, "no");
    await waitFor(() => !!outboundRequest("session/set_model"), "set_model");
    fail(outboundRequest("session/set_model")!.id as number, "no");

    expect(await settled).toMatch(/did not confirm/);
    expect(outboundRequest("session/prompt")).toBeUndefined();
  });

  it("stops the turn when a subagent starts on a blocked model", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Task: Explore auth",
        kind: "other",
        status: "pending",
        rawInput: {
          _toolName: "task",
          description: "Explore auth",
          model: "claude-opus-5",
        },
      },
    });
    await waitFor(
      () => parse().some((message) => message.method === "session/cancel"),
      "session/cancel",
    );
    expect(blockedErrors(events)).toHaveLength(1);
    expect(agentEvents(events)).toHaveLength(0);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("rejects the permission for a subagent on a blocked model", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    request(77, "session/request_permission", {
      sessionId: "cursor_1",
      toolCall: {
        toolCallId: "call_agent",
        kind: "other",
        rawInput: { _toolName: "task", model: "gpt-5.4" },
      },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
    });
    await waitFor(
      () => parse().some((message) => message.id === 77 && "result" in message),
      "permission response",
    );
    const response = parse().find((message) => message.id === 77)!;
    expect(response.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("stops the turn when Cursor's task event names a blocked model", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    emitAgentStart();
    request(99, "cursor/task", {
      toolCallId: "call_agent",
      description: "Explore auth",
      agentId: "child_1",
      model: "gemini-3-pro",
    });
    await waitFor(
      () => parse().some((message) => message.method === "session/cancel"),
      "session/cancel",
    );
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("lets a subagent on Grok or an inherited model run", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    request(99, "cursor/task", {
      toolCallId: "call_agent",
      description: "Explore auth",
      agentId: "child_1",
      model: "grok-4.6",
    });
    emitAgentStart();
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    expect(blockedErrors(events)).toHaveLength(0);
    expect(parse().some((m) => m.method === "session/cancel")).toBe(false);
  });

  async function openTurn(
    modelSettings: Record<string, string>,
    configOptions: unknown[],
  ) {
    const events: HarnessEvent[] = [];
    const turn = sendCursorTurn({
      sessionId: "cursor-live",
      cwd: "/repo",
      model: "cursor:composer-2.5",
      modelSettings,
      runtimeMode: "supervised",
      text: "explore the codebase",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    const settled = turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
    await waitFor(() => !!outboundRequest("initialize"), "initialize");
    reply(outboundRequest("initialize")!.id as number, {});
    await waitFor(() => !!outboundRequest("authenticate"), "authenticate");
    reply(outboundRequest("authenticate")!.id as number, {});
    await waitFor(() => !!outboundRequest("session/new"), "session/new");
    reply(outboundRequest("session/new")!.id as number, {
      sessionId: "cursor_1",
      configOptions,
    });
    await confirmModel();
    return { events, settled };
  }

  it("never lets a model setting pick another model", async () => {
    const { settled } = await openTurn({ modelVariant: "claude-opus-5" }, [
      { id: "model", category: "model", currentValue: "composer-2.5" },
      { id: "modelVariant", category: "model" },
    ]);
    await waitFor(() => !!outboundRequest("session/prompt"), "session/prompt");
    expect(
      parse().some(
        (message) =>
          message.method === "session/set_config_option" &&
          (message.params as { configId?: string }).configId ===
            "modelVariant",
      ),
    ).toBe(false);
    reply(outboundRequest("session/prompt")!.id as number, {
      stopReason: "end_turn",
    });
    expect(await settled).toBe("completed");
  });

  it("checks the model again after settings that swap it", async () => {
    const { settled } = await openTurn({ fast: "true" }, [
      { id: "model", category: "model", currentValue: "composer-2.5" },
      { id: "fast", currentValue: "false" },
    ]);
    await waitFor(
      () => outboundRequests("session/set_config_option").length === 2,
      "set fast",
    );
    // Cursor answers the setting with a different model in effect.
    reply(outboundRequests("session/set_config_option")[1]!.id as number, {
      configOptions: [
        { id: "model", category: "model", currentValue: "claude-opus-5" },
        { id: "fast", currentValue: "true" },
      ],
    });
    expect(await settled).toMatch(/claude-opus-5" is blocked/);
    expect(outboundRequest("session/prompt")).toBeUndefined();
  });

  it("leaves an ordinary tool with a model input alone", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    request(78, "session/request_permission", {
      sessionId: "cursor_1",
      toolCall: {
        toolCallId: "call_image",
        kind: "other",
        title: "Generate image",
        rawInput: { _toolName: "mcp_image", model: "gpt-image-2" },
      },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
    });
    await waitFor(
      () => events.some((event) => event.type === "approval.requested"),
      "approval.requested",
    );
    expect(blockedErrors(events)).toHaveLength(0);
    expect(parse().some((m) => m.method === "session/cancel")).toBe(false);
    reply(promptId, { stopReason: "end_turn" });
    await turn.catch(() => undefined);
  });

  function sendTurn(events: HarnessEvent[] = []) {
    const turn = sendCursorTurn({
      sessionId: "cursor-live",
      cwd: "/repo",
      model: "cursor:composer-2.5",
      modelSettings: {},
      runtimeMode: "supervised",
      text: "next",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    return turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
  }

  it("selects the model again after Cursor switched on its own between turns", async () => {
    const { promptId, turn } = await startTurn("cursor-live");
    reply(promptId, { stopReason: "end_turn" });
    await turn;
    // Cursor announces another model; the cache still says Composer.
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "current_model_update",
        currentModelId: "claude-opus-5",
      },
    });

    const settled = sendTurn();
    // The selection is not skipped: Composer is asked for again.
    await confirmModel(2);
    await waitFor(
      () => outboundRequests("session/prompt").length === 2,
      "second prompt",
    );
    reply(outboundRequests("session/prompt")[1]!.id as number, {
      stopReason: "end_turn",
    });
    expect(await settled).toBe("completed");
  });

  it("refuses the next prompt when Cursor moves off the model after confirming it", async () => {
    const { promptId, turn } = await startTurn("cursor-live");
    reply(promptId, { stopReason: "end_turn" });
    await turn;

    const settled = sendTurn();
    await waitFor(
      () => outboundRequests("session/set_config_option").length === 2,
      "second selection",
    );
    // The announcement lands before the confirmation is processed.
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", category: "model", currentValue: "composer-2.5" },
        ],
      },
    });
    reply(outboundRequests("session/set_config_option")[1]!.id as number, {});
    notify("session/update", {
      sessionId: "cursor_1",
      update: { sessionUpdate: "current_model_update", currentModelId: "gpt-5.4" },
    });
    expect(await settled).toMatch(/gpt-5.4" is blocked/);
    expect(outboundRequests("session/prompt")).toHaveLength(1);
  });

  it("stops a running turn when Cursor announces a blocked model", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", category: "model", currentValue: "claude-opus-5" },
        ],
      },
    });
    await waitFor(
      () => parse().some((message) => message.method === "session/cancel"),
      "session/cancel",
    );
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("stops a subagent known only by its Task title when its first event alone names the model", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Task: Explore auth",
        kind: "other",
        status: "pending",
        // No tool name in the input: only the title marks a subagent.
        rawInput: { description: "Explore auth", model: "claude-opus-5" },
      },
    });
    await waitFor(
      () => parse().some((message) => message.method === "session/cancel"),
      "session/cancel",
    );
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("checks arguments seen before the call was known to be a subagent", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    // Arguments first, with nothing yet marking a subagent.
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Working",
        kind: "other",
        status: "pending",
        rawInput: { description: "Explore auth", model: "gpt-5.4" },
      },
    });
    expect(blockedErrors(events)).toHaveLength(0);
    // The permission only repeats the id, with a title that marks a task.
    request(79, "session/request_permission", {
      sessionId: "cursor_1",
      toolCall: { toolCallId: "call_agent", title: "Task: Explore auth" },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
    });
    await waitFor(
      () => parse().some((message) => message.id === 79 && "result" in message),
      "permission response",
    );
    expect(parse().find((message) => message.id === 79)!.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });

  it("reads the options echoed by a selection reply that an announcement overtook", async () => {
    const { promptId, turn } = await startTurn("cursor-live");
    reply(promptId, { stopReason: "end_turn" });
    await turn;

    const settled = sendTurn();
    await waitFor(
      () => outboundRequests("session/set_config_option").length === 2,
      "second selection",
    );
    notify("session/update", {
      sessionId: "cursor_1",
      update: { sessionUpdate: "current_model_update", currentModelId: "composer-2.5" },
    });
    // The reply itself reports another, blocked, model.
    reply(outboundRequests("session/set_config_option")[1]!.id as number, {
      configOptions: [
        { id: "model", category: "model", currentValue: "gpt-5.4" },
      ],
    });
    expect(await settled).toMatch(/gpt-5.4" is blocked/);
    expect(outboundRequests("session/prompt")).toHaveLength(1);
  });

  it("reads subagent arguments sent as a JSON string", async () => {
    const { events, promptId, turn } = await startTurn("cursor-live");
    notify("session/update", {
      sessionId: "cursor_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_agent",
        title: "Task: Explore auth",
        kind: "other",
        status: "pending",
        rawInput: JSON.stringify({ description: "Explore", model: "gpt-5.4" }),
      },
    });
    await waitFor(
      () => parse().some((message) => message.method === "session/cancel"),
      "session/cancel",
    );
    expect(blockedErrors(events)).toHaveLength(1);
    reply(promptId, { stopReason: "cancelled" });
    await turn.catch(() => undefined);
  });
});
