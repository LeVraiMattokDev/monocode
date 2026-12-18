import { beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
const spawns: string[][] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number | null) => void) | undefined;
let onStderr: ((line: string) => void) | undefined;

vi.mock("../../core/child", () => ({
  resolveGeminiBinary: async () => ({ path: "/fake/gemini" }),
  spawnChild: async (_id: string, _command: string, args: string[]) => {
    spawns.push(args);
  },
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (value: string) => void,
    exit: (code: number | null) => void,
    stderr: (value: string) => void,
  ) => {
    onLine = line;
    onExit = exit;
    onStderr = stderr;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
  },
}));

const {
  bindGeminiSession,
  cancelGeminiTurn,
  respondGeminiApproval,
  sendGeminiTurn,
  stopGeminiSession,
} = await import("./gemini");
const { resetGeminiAcpFlags } = await import("./geminiLaunch");
import type { HarnessEvent } from "../../core/types";

type Message = {
  id?: number;
  method?: string;
  params?: Record<string, unknown> & { [key: string]: any };
  result?: Record<string, unknown> & { [key: string]: any };
};

const parse = (): Message[] => sent.map((line) => JSON.parse(line));
const last = (method: string) =>
  parse()
    .filter((message) => message.method === method)
    .at(-1)!;
const count = (method: string) =>
  parse().filter((message) => message.method === method).length;

function reply(id: number, result: unknown) {
  onLine!(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

async function waitFor(predicate: () => boolean, label: string) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(parse().map((message) => message.method ?? `reply:${message.id}`))}`,
  );
}

const SETUP = {
  sessionId: "gemini-session-1",
  modes: {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "autoEdit", name: "Auto Edit" },
      { id: "yolo", name: "YOLO" },
      { id: "plan", name: "Plan" },
    ],
  },
  models: {
    currentModelId: "auto",
    availableModels: [
      { modelId: "auto", name: "Auto" },
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
  },
};

describe("Gemini live ACP sequence", () => {
  beforeEach(() => {
    sent.length = 0;
    spawns.length = 0;
    onLine = undefined;
    onExit = undefined;
    onStderr = undefined;
    resetGeminiAcpFlags();
  });

  it("falls back to --experimental-acp, then applies model and mode", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-fallback",
      cwd: "/repo",
      model: "gemini:gemini-2.5-flash",
      runtimeMode: "auto-accept-edits",
      text: "inspect this",
      attachments: [],
      onEvent: (event) => events.push(event),
    });

    await waitFor(() => count("initialize") === 1, "first initialize");
    expect(spawns[0]).toEqual(["--acp"]);
    // An older CLI rejects the switch and exits before answering.
    onStderr?.("Unknown argument: acp");
    onExit?.(1);

    await waitFor(() => count("initialize") === 2, "second initialize");
    expect(spawns[1]).toEqual(["--experimental-acp"]);
    reply(last("initialize").id!, { protocolVersion: 1 });

    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, SETUP);

    await waitFor(() => count("session/set_model") === 1, "set_model");
    expect(last("session/set_model").params).toEqual({
      sessionId: "gemini-session-1",
      modelId: "gemini-2.5-flash",
    });
    reply(last("session/set_model").id!, {});

    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    expect(last("session/set_mode").params?.modeId).toBe("autoEdit");
    reply(last("session/set_mode").id!, {});

    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    expect(last("session/prompt").params?.prompt).toEqual([
      { type: "text", text: "inspect this" },
    ]);
    reply(last("session/prompt").id!, { stopReason: "end_turn" });

    await turn;
    expect(events).toContainEqual({
      type: "session.providerBound",
      providerSessionId: "gemini-session-1",
    });
    expect(events.some((event) => event.type === "session.error")).toBe(false);
    await stopGeminiSession("gemini-live-fallback");

    // The accepted flag is remembered for the next spawn of that binary.
    const again = sendGeminiTurn({
      sessionId: "gemini-live-cached",
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode: "supervised",
      text: "hi",
      attachments: [],
      onEvent: () => undefined,
    });
    await waitFor(() => count("initialize") === 3, "cached initialize");
    expect(spawns[2]).toEqual(["--experimental-acp"]);
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 2, "cached session/new");
    reply(last("session/new").id!, SETUP);
    await waitFor(() => count("session/set_mode") === 2, "cached set_mode");
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 2, "cached prompt");
    reply(last("session/prompt").id!, { stopReason: "end_turn" });
    await again;
    await stopGeminiSession("gemini-live-cached");
  });

  it("skips unlisted models and current modes, and answers approvals with Gemini option ids", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-approval",
      cwd: "/repo",
      model: "gemini:gemini-1.0-retired",
      runtimeMode: "supervised",
      text: "edit it",
      attachments: [],
      onEvent: (event) => events.push(event),
    });

    await waitFor(() => count("initialize") === 1, "initialize");
    expect(spawns[0]).toEqual(["--acp"]);
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, SETUP);

    // The mode is sent on every turn, even when the cache already has it.
    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    expect(last("session/set_mode").params?.modeId).toBe("default");
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    expect(count("session/set_model")).toBe(0);

    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "session/request_permission",
        params: {
          sessionId: "gemini-session-1",
          toolCall: {
            toolCallId: "call-1",
            title: "Edit main.ts",
            kind: "edit",
          },
          options: [
            {
              optionId: "proceed_always",
              kind: "allow_always",
              name: "Always",
            },
            { optionId: "proceed_once", kind: "allow_once", name: "Allow" },
            { optionId: "cancel", kind: "reject_once", name: "Reject" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((event) => event.type === "approval.requested"),
      "approval.requested",
    );
    respondGeminiApproval("gemini-live-approval", 77, "allow");
    await waitFor(
      () => parse().some((message) => message.id === 77 && message.result),
      "permission response",
    );
    expect(parse().find((message) => message.id === 77)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "proceed_once" },
    });

    reply(last("session/prompt").id!, { stopReason: "end_turn" });
    await turn;
    await stopGeminiSession("gemini-live-approval");
  });

  it("loads a bound Gemini session instead of creating a new one", async () => {
    bindGeminiSession("gemini-live-load", "persisted-session", "/repo");
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-load",
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode: "full-access",
      text: "continue",
      attachments: [],
      onEvent: () => undefined,
    });

    await waitFor(() => count("initialize") === 1, "initialize");
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/load") === 1, "session/load");
    expect(last("session/load").params?.sessionId).toBe("persisted-session");
    reply(last("session/load").id!, { modes: SETUP.modes });

    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    expect(last("session/set_mode").params).toEqual({
      sessionId: "persisted-session",
      modeId: "yolo",
    });
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    reply(last("session/prompt").id!, { stopReason: "end_turn" });

    await turn;
    expect(count("session/new")).toBe(0);
    await stopGeminiSession("gemini-live-load");
  });

  it("fails the turn when the CLI dies mid-prompt, and asks before commands in Auto", async () => {
    const events: HarnessEvent[] = [];
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-crash",
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode: "auto",
      text: "refactor it",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    const settled = turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
    await waitFor(() => count("initialize") === 1, "initialize");
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, SETUP);
    // Auto is not Full access: no yolo, so commands still need approval.
    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    expect(last("session/set_mode").params?.modeId).toBe("autoEdit");
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 91,
        method: "session/request_permission",
        params: {
          sessionId: "gemini-session-1",
          toolCall: {
            toolCallId: "call-2",
            title: "rm -rf build",
            kind: "execute",
          },
          options: [
            { optionId: "proceed_once", kind: "allow_once", name: "Allow" },
            { optionId: "cancel", kind: "reject_once", name: "Reject" },
          ],
        },
      }),
    );
    await waitFor(
      () => events.some((event) => event.type === "approval.requested"),
      "approval.requested",
    );
    respondGeminiApproval("gemini-live-crash", 91, "deny");

    // A partial reply, then the process dies on its own.
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "gemini-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Half of the" },
          },
        },
      }),
    );
    onExit?.(139);
    expect(await settled).toMatch(/exited unexpectedly \(code 139\)/);
    expect(
      events.some(
        (event) =>
          event.type === "session.error" &&
          /exited unexpectedly/.test(event.message),
      ),
    ).toBe(true);
  });

  it("treats a stop the user asked for as a stop, not a failure", async () => {
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-stop",
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode: "supervised",
      text: "go",
      attachments: [],
      onEvent: () => undefined,
    });
    await waitFor(() => count("initialize") === 1, "initialize");
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, SETUP);
    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    await cancelGeminiTurn("gemini-live-stop");
    onExit?.(null);
    await expect(turn).resolves.toBeUndefined();
    await stopGeminiSession("gemini-live-stop");
  });

  it("stops before the prompt when the CLI only offers yolo and Auto was chosen", async () => {
    const turn = sendGeminiTurn({
      sessionId: "gemini-live-yolo-only",
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode: "auto",
      text: "go",
      attachments: [],
      onEvent: () => undefined,
    });
    const settled = turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
    await waitFor(() => count("initialize") === 1, "initialize");
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, {
      ...SETUP,
      modes: {
        currentModeId: "yolo",
        availableModes: [{ id: "yolo", name: "YOLO" }],
      },
    });
    expect(await settled).toMatch(/needs one of Gemini CLI's approval modes/);
    expect(count("session/set_mode")).toBe(0);
    expect(count("session/prompt")).toBe(0);
  });

  async function open(
    sessionId: string,
    runtimeMode: "supervised" | "full-access",
    modes: unknown,
    intent?: "plan",
    events: HarnessEvent[] = [],
  ) {
    const turn = sendGeminiTurn({
      sessionId,
      cwd: "/repo",
      model: "gemini:auto",
      runtimeMode,
      intent,
      text: "go",
      attachments: [],
      onEvent: (event) => events.push(event),
    });
    const settled = turn.then(
      () => "completed",
      (error: Error) => error.message,
    );
    await waitFor(() => count("initialize") === 1, "initialize");
    reply(last("initialize").id!, { protocolVersion: 1 });
    await waitFor(() => count("session/new") === 1, "session/new");
    reply(last("session/new").id!, { ...SETUP, modes });
    return { settled };
  }

  it.each([
    ["supervised", undefined],
    ["full-access", "plan"],
  ] as const)(
    "never prompts a %s turn (%s) on a session stuck in yolo with no modes to select",
    async (runtimeMode, intent) => {
      const { settled } = await open(
        `gemini-live-stuck-${runtimeMode}`,
        runtimeMode,
        { currentModeId: "yolo", availableModes: [] },
        intent,
      );
      expect(await settled).toMatch(/is in yolo mode and offers no other/);
      expect(count("session/set_mode")).toBe(0);
      expect(count("session/prompt")).toBe(0);
    },
  );

  it("prompts a session without selectable modes whose current mode suits the turn", async () => {
    const { settled } = await open("gemini-live-nomodes", "supervised", {
      currentModeId: "default",
      availableModes: [],
    });
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    expect(count("session/set_mode")).toBe(0);
    reply(last("session/prompt").id!, { stopReason: "end_turn" });
    expect(await settled).toBe("completed");
    await stopGeminiSession("gemini-live-nomodes");
  });

  it("stops a running supervised turn when Gemini moves itself to yolo", async () => {
    const events: HarnessEvent[] = [];
    const { settled } = await open(
      "gemini-live-drift",
      "supervised",
      SETUP.modes,
      undefined,
      events,
    );
    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    reply(last("session/set_mode").id!, {});
    await waitFor(() => count("session/prompt") === 1, "session/prompt");
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "gemini-session-1",
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: "yolo",
          },
        },
      }),
    );
    await waitFor(() => count("session/cancel") === 1, "session/cancel");
    expect(
      events.some(
        (event) =>
          event.type === "session.error" &&
          /Gemini CLI switched this session to yolo mode/.test(event.message),
      ),
    ).toBe(true);
    await settled;
    await stopGeminiSession("gemini-live-drift");
  });

  it("never prompts when Gemini moves to yolo while the mode is being set", async () => {
    const { settled } = await open(
      "gemini-live-race",
      "supervised",
      SETUP.modes,
    );
    await waitFor(() => count("session/set_mode") === 1, "set_mode");
    onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "gemini-session-1",
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: "yolo",
          },
        },
      }),
    );
    reply(last("session/set_mode").id!, {});
    expect(await settled).toMatch(
      /needs one of Gemini CLI's approval modes default, plan, but Gemini CLI switched this session to yolo mode/,
    );
    expect(count("session/prompt")).toBe(0);
  });
});
