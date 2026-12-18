import { nativeModelId } from "../../../../features/sessions/model/models";
import type { RuntimeMode } from "../../../../features/sessions/model/session";
import type { AcpClient, AcpHandlers } from "../../core/acp";
import { AcpSubagents } from "../../core/acpSubagents";
import { killChild, resolveGeminiBinary, unwatchChild } from "../../core/child";
import {
  eventsFromAcpUpdate,
  permissionRequestFromAcp,
  pickAutoOption,
} from "../grok/grokProtocol";
import type {
  ApprovalDecision,
  HarnessEvent,
  HarnessSessionInput,
  SendTurnInput,
  SteerTurnInput,
} from "../../core/types";
import { launchGeminiAcp } from "./geminiLaunch";
import {
  GEMINI_AUTH_HELP,
  asRecord,
  geminiAccessMode,
  geminiAvailableModeIds,
  geminiAvailableModelIds,
  geminiCurrentModeId,
  geminiCurrentModelId,
  geminiModeId,
  geminiModeSuits,
  geminiModeDriftMessage,
  geminiPermissionOptionId,
  geminiPromptBlocks,
  geminiSessionId,
  geminiStartupError,
} from "./geminiProtocol";

type Live = {
  subagents: AcpSubagents;
  acp: AcpClient;
  acpSessionId: string;
  cwd: string;
  modelId: string;
  /** Empty when the CLI reported no models; selection is then left to it. */
  modelIds: string[];
  canSetModel: boolean;
  modeId: string;
  modeIds: string[];
  /** Counts the modes Gemini announced on its own. */
  modeAnnouncements: number;
  muteUpdates: boolean;
  /** The user stopped the turn. */
  cancelled: boolean;
  /** A `session/prompt` is in flight. */
  promptActive: boolean;
  /** The CLI exited on its own; set with its exit code. */
  exited?: { code: number | null };
  runtimeMode: RuntimeMode;
  planning: boolean;
  onEvent: (event: HarnessEvent) => void;
  approvals: Map<number, (decision: ApprovalDecision) => void>;
  turns: Promise<void>;
};

type Resume = { acpSessionId: string; cwd: string };

const INIT_TIMEOUT_MS = 20_000;
const SESSION_TIMEOUT_MS = 45_000;
const CONTROL_TIMEOUT_MS = 20_000;
const PROMPT_TIMEOUT_MS = 30 * 60_000;

const liveByThread = new Map<string, Live>();
const resumeByThread = new Map<string, Resume>();
const cancelledThreads = new Set<string>();

/** Live Gemini CLI adapter. Spawns `gemini --acp` over standard ACP. */
export async function sendGeminiTurn(input: SendTurnInput): Promise<void> {
  let live: Live;
  try {
    live = await ensureLive(input);
  } catch (error) {
    cancelledThreads.delete(input.sessionId);
    throw error;
  }
  if (cancelledThreads.delete(input.sessionId)) return;

  live.onEvent = input.onEvent;
  live.runtimeMode = input.runtimeMode;
  live.planning = input.intent === "plan";
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      try {
        await applyModelSelection(live, input);
        if (live.cancelled) return;
        await applyRuntimeMode(live, input.runtimeMode, live.planning);
        if (live.cancelled) return;
        await prompt(live, input);
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      }
    });

  try {
    await live.turns;
  } catch (error) {
    if (liveByThread.get(input.sessionId) === live) {
      await stopGeminiSession(input.sessionId);
    }
    throw error;
  }
}

/**
 * A second `session/prompt` makes Gemini abort the running one, which would
 * end MonoCode's turn early, so follow-ups queue instead (`canSteer: false`).
 */
export async function steerGeminiTurn(_input: SteerTurnInput): Promise<void> {
  throw new Error("Gemini CLI does not support steering an in-flight turn");
}

export function respondGeminiApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
): void {
  liveByThread.get(sessionId)?.approvals.get(requestId)?.(decision);
}

export async function cancelGeminiTurn(sessionId: string): Promise<void> {
  const live = liveByThread.get(sessionId);
  if (!live) {
    cancelledThreads.add(sessionId);
    return;
  }
  live.cancelled = true;
  live.muteUpdates = true;
  resolveApprovals(live);
  await live.acp
    .notify("session/cancel", { sessionId: live.acpSessionId })
    .catch(() => undefined);
  live.acp.rejectPending(new Error("cancelled"));
}

export async function stopGeminiSession(sessionId: string): Promise<void> {
  cancelledThreads.delete(sessionId);
  const live = liveByThread.get(sessionId);
  liveByThread.delete(sessionId);
  if (live) {
    live.muteUpdates = true;
    live.cancelled = true;
    resolveApprovals(live);
  }
  live?.acp.close();
  unwatchChild(sessionId);
  await killChild(sessionId).catch(() => undefined);
}

export async function forgetGeminiSession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  await stopGeminiSession(sessionId);
}

export function bindGeminiSession(
  threadId: string,
  acpSessionId: string,
  cwd: string,
): void {
  const sessionId = acpSessionId.trim();
  if (!threadId || !sessionId || !cwd.trim()) return;
  resumeByThread.set(threadId, { acpSessionId: sessionId, cwd });
}

async function ensureLive(input: HarnessSessionInput): Promise<Live> {
  const existing = liveByThread.get(input.sessionId);
  if (existing && existing.cwd === input.cwd) {
    existing.onEvent = input.onEvent;
    existing.runtimeMode = input.runtimeMode;
    existing.planning = input.intent === "plan";
    return existing;
  }
  if (existing) {
    resumeByThread.delete(input.sessionId);
    await stopGeminiSession(input.sessionId);
  }

  const resume = resumeByThread.get(input.sessionId);
  const canLoad = resume != null && resume.cwd === input.cwd;
  if (resume && resume.cwd !== input.cwd)
    resumeByThread.delete(input.sessionId);

  const { path } = await resolveGeminiBinary();
  const handlers: AcpHandlers = {};
  const liveRef: { current: Live | null } = { current: null };
  const muteGate = { current: false };
  let acp: AcpClient | null = null;

  handlers.onNotification = (method, params) => {
    if (muteGate.current) return;
    const live = liveRef.current;
    if (!live) return;
    // A mode change counts even when the turn's output is muted.
    noteGeminiMode(live, method, params);
    if (live.muteUpdates) return;
    handleNotification(live, method, params);
  };
  handlers.onRequest = (id, method, params) => {
    const live = liveRef.current;
    if (!live) {
      void acp
        ?.respondError(id, {
          code: -32601,
          message: `Method not found: ${method}`,
        })
        .catch(() => undefined);
      return;
    }
    void handleRequest(live, id, method, params);
  };

  const emit = (event: HarnessEvent) => {
    (liveRef.current?.onEvent ?? input.onEvent)(event);
  };

  try {
    try {
      ({ acp } = await launchGeminiAcp({
        childId: input.sessionId,
        path,
        cwd: input.cwd,
        handlers,
        initTimeoutMs: INIT_TIMEOUT_MS,
        onExit: (code) => {
          // An exit nobody asked for is a failure, not a stop: the turn must
          // not finish as completed with a partial reply.
          const live = liveRef.current;
          if (live && !live.cancelled) live.exited = { code };
          acp?.close(new Error("Gemini CLI exited"));
          liveByThread.delete(input.sessionId);
          emit({ type: "session.ended", code });
        },
        onStderr: (line) => console.debug("[monocode] gemini stderr", line),
      }));
    } catch (error) {
      throw geminiStartupError(error);
    }

    let setup: unknown;
    let acpSessionId: string | undefined;
    let didLoad = false;
    if (canLoad && resume) {
      // Replayed history from session/load must not be re-rendered.
      muteGate.current = true;
      try {
        setup = await acp.request(
          "session/load",
          { sessionId: resume.acpSessionId, cwd: input.cwd, mcpServers: [] },
          SESSION_TIMEOUT_MS,
        );
        acpSessionId = geminiSessionId(setup) ?? resume.acpSessionId;
        didLoad = true;
      } catch {
        setup = undefined;
        acpSessionId = undefined;
      } finally {
        muteGate.current = false;
      }
    }

    if (!acpSessionId) {
      try {
        setup = await acp.request(
          "session/new",
          { cwd: input.cwd, mcpServers: [] },
          SESSION_TIMEOUT_MS,
        );
      } catch (error) {
        throw geminiStartupError(error);
      }
      acpSessionId = geminiSessionId(setup);
    }
    if (!acpSessionId)
      throw new Error("Gemini CLI did not return a session id");

    const live: Live = {
      subagents: new AcpSubagents(),
      acp,
      acpSessionId,
      cwd: input.cwd,
      modelId: geminiCurrentModelId(setup) ?? "",
      modelIds: geminiAvailableModelIds(setup),
      canSetModel: true,
      modeId: geminiCurrentModeId(setup) ?? "",
      modeIds: geminiAvailableModeIds(setup),
      modeAnnouncements: 0,
      muteUpdates: didLoad,
      cancelled: false,
      promptActive: false,
      runtimeMode: input.runtimeMode,
      planning: input.intent === "plan",
      onEvent: input.onEvent,
      approvals: new Map(),
      turns: Promise.resolve(),
    };
    liveRef.current = live;
    liveByThread.set(input.sessionId, live);
    resumeByThread.set(input.sessionId, { acpSessionId, cwd: input.cwd });
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: acpSessionId,
    });
    live.onEvent({ type: "session.started" });
    return live;
  } catch (error) {
    acp?.close(error instanceof Error ? error : new Error(String(error)));
    await stopGeminiSession(input.sessionId);
    throw error;
  }
}

async function applyModelSelection(
  live: Live,
  input: HarnessSessionInput,
): Promise<void> {
  const modelId = nativeModelId(input.model).trim();
  if (!modelId || modelId === live.modelId || !live.canSetModel) return;
  // Only send ids this session listed: the bundled `auto` fallback, or a model
  // saved from another account, would otherwise fail the whole turn.
  if (!live.modelIds.includes(modelId)) return;
  try {
    await live.acp.request(
      "session/set_model",
      { sessionId: live.acpSessionId, modelId },
      CONTROL_TIMEOUT_MS,
    );
  } catch (error) {
    // `session/set_model` is still unstable in ACP; a CLI without it keeps
    // its own model rather than failing the prompt.
    const detail = error instanceof Error ? error.message : String(error);
    if (!/method not found|not supported|unknown method/i.test(detail))
      throw error;
    live.canSetModel = false;
    return;
  }
  live.modelId = modelId;
}

async function applyRuntimeMode(
  live: Live,
  runtimeMode: RuntimeMode,
  planning: boolean,
): Promise<void> {
  // Also refuses a session stuck in a mode that grants more than asked.
  const modeId = geminiModeId(runtimeMode, planning, live.modeIds, live.modeId);
  // Sent on every turn, whatever the cache says: Gemini changes modes on
  // its own (plan → default after an approval, for one).
  if (!modeId) return;
  const announced = live.modeAnnouncements;
  await live.acp.request(
    "session/set_mode",
    { sessionId: live.acpSessionId, modeId },
    CONTROL_TIMEOUT_MS,
  );
  // A mode Gemini announced while this was in flight is the newer word.
  if (live.modeAnnouncements === announced) live.modeId = modeId;
  else if (!geminiModeSuits(runtimeMode, planning, live.modeId))
    throw new Error(geminiModeDriftMessage(runtimeMode, planning, live.modeId));
}

async function prompt(live: Live, input: SendTurnInput): Promise<void> {
  try {
    const blocks = geminiPromptBlocks(input.text, input.attachments);
    if (blocks.length === 0) return;
    const pending = live.acp.request(
      "session/prompt",
      { sessionId: live.acpSessionId, prompt: blocks },
      PROMPT_TIMEOUT_MS,
    );
    live.promptActive = true;
    input.onAccepted?.();
    await pending;
    live.promptActive = false;
  } catch (caught) {
    live.promptActive = false;
    if (live.cancelled) return;
    const error = live.exited ? geminiExitError(live.exited.code) : caught;
    const detail = error instanceof Error ? error.message : String(error);
    live.onEvent({
      type: "session.error",
      message: /auth|credential|api key|login|GEMINI_API_KEY/i.test(detail)
        ? `${detail.trim()}\n\n${GEMINI_AUTH_HELP}`
        : detail,
    });
    throw error;
  }
}

export function geminiExitError(code: number | null): Error {
  return new Error(
    `Gemini CLI exited unexpectedly${code === null ? "" : ` (code ${code})`} before the turn finished.`,
  );
}

/**
 * Tracks the mode Gemini says it is in, and stops a running turn that moved
 * to a mode granting more than the access chosen for it (yolo on a
 * supervised turn, say).
 */
function noteGeminiMode(live: Live, method: string, params: unknown): void {
  if (method !== "session/update") return;
  const update = asRecord(asRecord(params)?.update);
  if (update?.sessionUpdate !== "current_mode_update") return;
  const raw = update.currentModeId ?? update.current_mode_id;
  if (typeof raw !== "string" || !raw.trim()) return;
  const modeId = raw.trim();
  live.modeId = modeId;
  live.modeAnnouncements += 1;
  if (!live.promptActive || live.cancelled) return;
  if (geminiModeSuits(live.runtimeMode, live.planning, modeId)) return;
  live.onEvent({
    type: "session.error",
    message: geminiModeDriftMessage(live.runtimeMode, live.planning, modeId),
  });
  for (const [threadId, entry] of liveByThread) {
    if (entry === live) void cancelGeminiTurn(threadId);
  }
}

function handleNotification(live: Live, method: string, params: unknown): void {
  if (method !== "session/update") return;
  const events = eventsFromAcpUpdate(params);
  for (const event of live.subagents.route(params, events)) {
    live.onEvent(event);
  }
}

async function handleRequest(
  live: Live,
  id: number,
  method: string,
  params: unknown,
): Promise<void> {
  if (method === "session/request_permission") {
    await handlePermission(live, id, params);
    return;
  }
  await live.acp
    .respondError(id, { code: -32601, message: `Method not found: ${method}` })
    .catch(() => undefined);
}

async function handlePermission(
  live: Live,
  id: number,
  params: unknown,
): Promise<void> {
  const request = permissionRequestFromAcp(params);
  const options = asRecord(params)?.options;
  if (request.callId) {
    live.onEvent({
      type: "tool.updated",
      callId: request.callId,
      title: request.title,
      kind: request.kind,
      preview: request.preview,
    });
  }

  if (live.planning) {
    const readOnly = request.kind === "read" || request.kind === "search";
    await respondPermission(
      live,
      id,
      geminiPermissionOptionId(readOnly ? "allow" : "deny", options),
    );
    return;
  }

  // Gemini's own approval modes cover most of this; the client check catches
  // requests from a CLI that advertised no modes at all.
  if (
    pickAutoOption(
      geminiAccessMode(live.runtimeMode),
      request.kind,
      request.optionIds,
    )
  ) {
    await respondPermission(
      live,
      id,
      geminiPermissionOptionId("allow", options),
    );
    return;
  }

  live.onEvent({
    type: "approval.requested",
    requestId: id,
    title: request.title,
    kind: request.kind,
    callId: request.callId,
    preview: request.preview,
  });
  const decision = await new Promise<ApprovalDecision>((resolve) => {
    live.approvals.set(id, resolve);
  });
  live.approvals.delete(id);
  live.onEvent({ type: "approval.resolved", requestId: id, decision });
  await respondPermission(
    live,
    id,
    geminiPermissionOptionId(decision, options),
  );
}

async function respondPermission(
  live: Live,
  id: number,
  optionId: string,
): Promise<void> {
  await live.acp.respond(id, {
    outcome: { outcome: "selected", optionId },
  });
}

function resolveApprovals(live: Live): void {
  for (const resolve of live.approvals.values()) resolve("deny");
  live.approvals.clear();
}
