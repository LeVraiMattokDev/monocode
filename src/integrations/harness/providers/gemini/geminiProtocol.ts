import {
  promptBlocks,
  type PromptContentBlock,
} from "../../../../features/sessions/model/attachments";
import type { AgentModel } from "../../../../features/sessions/model/models";
import type {
  Attachment,
  RuntimeMode,
} from "../../../../features/sessions/model/session";
import type { ApprovalDecision } from "../../core/types";
import { permissionOptionId } from "../grok/grokProtocol";

export const GEMINI_AUTH_HELP =
  "Run `gemini` once in a terminal to sign in with Google (or choose GEMINI_API_KEY there), then retry.";

/**
 * Gemini CLI renamed its ACP switch. Newer releases take `--acp`; older ones
 * only know `--experimental-acp`.
 */
export const GEMINI_ACP_FLAGS = ["--acp", "--experimental-acp"] as const;
export type GeminiAcpFlag = (typeof GEMINI_ACP_FLAGS)[number];

/** Try the flag that last worked first, then the other one. */
export function geminiAcpFlagOrder(
  preferred?: GeminiAcpFlag | null,
): GeminiAcpFlag[] {
  if (!preferred) return [...GEMINI_ACP_FLAGS];
  return [preferred, ...GEMINI_ACP_FLAGS.filter((flag) => flag !== preferred)];
}

/** yargs rejects an unknown switch on stderr before the CLI ever reads stdin. */
export function geminiAcpFlagRejected(stderr: string): boolean {
  return /(?:unknown|unrecognized|invalid|not a valid) (?:argument|option|flag)s?\b[^\n]*\b(?:experimental-)?acp\b/i.test(
    stderr,
  );
}

/**
 * Whether a failed `initialize` should be retried with the other ACP flag.
 * A CLI that exits or never answers on startup is assumed not to know the
 * flag; a JSON-RPC error means ACP started, so retrying cannot help.
 */
export function shouldRetryGeminiAcpFlag(attempt: {
  exited: boolean;
  timedOut: boolean;
  stderr: string;
}): boolean {
  return (
    attempt.exited || attempt.timedOut || geminiAcpFlagRejected(attempt.stderr)
  );
}

/** Gemini accepts the standard ACP text, image, and resource-link blocks. */
export function geminiPromptBlocks(
  text: string,
  attachments: Attachment[] = [],
): PromptContentBlock[] {
  return promptBlocks(text, attachments);
}

/** Mode ids the session advertised in `modes.availableModes`. */
export function geminiAvailableModeIds(result: unknown): string[] {
  const modes = asRecord(asRecord(result)?.modes);
  const raw = modes?.availableModes ?? modes?.available_modes;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const id = String(rec?.id ?? rec?.modeId ?? rec?.mode_id ?? "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function geminiCurrentModeId(result: unknown): string | undefined {
  const modes = asRecord(asRecord(result)?.modes);
  const value = modes?.currentModeId ?? modes?.current_mode_id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The Gemini approval modes a turn may run in, most wanted first. A mode is
 * listed only when it grants no more than the chosen access: yolo approves
 * every tool, so only a Full access turn that is not planning accepts it.
 */
export function geminiModesFor(
  runtimeMode: RuntimeMode,
  planning: boolean,
): string[] {
  // Without a native plan mode, `default` plus client-side denial of
  // non-read permissions keeps a planning turn read-only.
  if (planning) return ["plan", "default"];
  const access = geminiAccessMode(runtimeMode);
  if (access === "supervised") return ["default", "plan"];
  if (access === "auto-accept-edits") return ["autoedit", "default", "plan"];
  return ["yolo", "autoedit", "default", "plan"];
}

/** True when `modeId` grants no more than the turn's access. */
export function geminiModeSuits(
  runtimeMode: RuntimeMode,
  planning: boolean,
  modeId: string,
): boolean {
  return geminiModesFor(runtimeMode, planning).includes(normalizeMode(modeId));
}

/**
 * Map MonoCode access levels onto Gemini approval modes, choosing only ids the
 * session advertised. Returns null when nothing needs sending: the session
 * advertised no modes (an older CLI without `session/set_mode`) and its
 * current mode, when it reported one, suits the turn. Throws when the turn
 * would otherwise run with more access than chosen: the CLI offers no
 * suitable mode, or it sits in an unsuitable one and offers no way out.
 */
export function geminiModeId(
  runtimeMode: RuntimeMode,
  planning: boolean,
  available: readonly string[],
  current?: string,
): string | null {
  const wanted = geminiModesFor(runtimeMode, planning);
  if (available.length === 0) {
    if (current && !geminiModeSuits(runtimeMode, planning, current)) {
      throw new Error(geminiNoModeMessage(runtimeMode, planning, [], current));
    }
    return null;
  }
  // With modes to choose from, a more restrictive one than asked is only a
  // last resort for the access levels, never the first pick.
  for (const want of wanted) {
    const hit = available.find((id) => normalizeMode(id) === want);
    if (hit) return hit;
  }
  throw new Error(
    geminiNoModeMessage(runtimeMode, planning, available, current),
  );
}

/** Says which modes the requested turn needs and what the CLI has instead. */
export function geminiNoModeMessage(
  runtimeMode: RuntimeMode,
  planning: boolean,
  available: readonly string[],
  current?: string,
): string {
  const offered = available.length
    ? `this session offers only ${available.join(", ")}`
    : `this session is in ${current} mode and offers no other`;
  return modeMessage(runtimeMode, planning, offered);
}

/** For a session that left a suitable mode by itself. */
export function geminiModeDriftMessage(
  runtimeMode: RuntimeMode,
  planning: boolean,
  modeId: string,
): string {
  return modeMessage(
    runtimeMode,
    planning,
    `Gemini CLI switched this session to ${modeId} mode`,
  );
}

function modeMessage(
  runtimeMode: RuntimeMode,
  planning: boolean,
  found: string,
): string {
  // Written the way Gemini CLI spells them.
  const needed = geminiModesFor(runtimeMode, planning)
    .map((mode) => (mode === "autoedit" ? "autoEdit" : mode))
    .join(", ");
  const turn = planning
    ? "A planning turn"
    : `A turn with ${RUNTIME_MODE_NAME[runtimeMode]} access`;
  return `${turn} needs one of Gemini CLI's approval modes ${needed}, but ${found}. MonoCode stopped the turn instead of granting more access.`;
}

const RUNTIME_MODE_NAME: Record<RuntimeMode, string> = {
  supervised: "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full",
};

/**
 * The access a Gemini session really gets. Gemini has no AI reviewer to back
 * `auto`, so it auto-accepts edits and still asks before commands; only
 * Full access approves everything.
 */
export function geminiAccessMode(runtimeMode: RuntimeMode): RuntimeMode {
  return runtimeMode === "auto" ? "auto-accept-edits" : runtimeMode;
}

function normalizeMode(id: string): string {
  return id.toLowerCase().replace(/[-_\s]/g, "");
}

export function geminiStartupError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (/auth|credential|api key|login|sign in|GEMINI_API_KEY/i.test(detail)) {
    return new Error(`${detail.trim()}\n\n${GEMINI_AUTH_HELP}`);
  }
  if (/timed out/i.test(detail)) {
    return new Error(`Gemini CLI did not start. ${GEMINI_AUTH_HELP}`);
  }
  return new Error(`Gemini CLI did not start. ${detail}`);
}

export function geminiSessionId(result: unknown): string | undefined {
  const rec = asRecord(result);
  const id = rec?.sessionId ?? rec?.session_id ?? rec?.id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export function geminiCurrentModelId(result: unknown): string | undefined {
  const models = asRecord(asRecord(result)?.models);
  const value = models?.currentModelId ?? models?.current_model_id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Native ids from `models.availableModels`, in the order Gemini lists them. */
export function geminiAvailableModelIds(result: unknown): string[] {
  return modelsFromGeminiSession(result, false).map(
    (model) => model.nativeId ?? "",
  );
}

/**
 * Read the ACP SessionModelState from `session/new`. Gemini's current model
 * goes first so a newly selected provider starts on what the CLI would use.
 */
export function modelsFromGeminiSession(
  result: unknown,
  currentFirst = true,
): AgentModel[] {
  const state = asRecord(asRecord(result)?.models);
  const raw = state?.availableModels ?? state?.available_models;
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const item of raw) {
    const model = asRecord(item);
    if (!model) continue;
    const nativeId = String(
      model.modelId ?? model.model_id ?? model.value ?? model.id ?? "",
    ).trim();
    if (!nativeId || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const name = String(model.name ?? model.title ?? "").trim();
    models.push({
      id: `gemini:${nativeId}`,
      harness: "gemini",
      name: name || geminiModelName(nativeId),
      nativeId,
    });
  }

  const current = geminiCurrentModelId(result);
  if (currentFirst && current) {
    const index = models.findIndex((model) => model.nativeId === current);
    if (index > 0) models.unshift(...models.splice(index, 1));
  }
  return models;
}

/** `gemini-2.5-pro` → `Gemini 2.5 Pro`; `auto` → `Auto`. */
export function geminiModelName(nativeId: string): string {
  return nativeId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Gemini names its permission options `proceed_once`, `proceed_always`,
 * `cancel` and so on, so match on the advertised ACP kind before falling back
 * to the common id spellings.
 */
export function geminiPermissionOptionId(
  decision: ApprovalDecision,
  options: unknown,
): string {
  const list = Array.isArray(options) ? options : [];
  const entries = list.flatMap((item) => {
    const rec = asRecord(item);
    const id = rec?.optionId ?? rec?.option_id;
    return typeof id === "string"
      ? [{ id, kind: typeof rec?.kind === "string" ? rec.kind : "" }]
      : [];
  });
  const kinds =
    decision === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const hit = entries.find((entry) => entry.kind === kind);
    if (hit) return hit.id;
  }
  const ids = entries.map((entry) => entry.id);
  if (decision === "allow") {
    const proceed = ids.find((id) => id === "proceed_once");
    if (proceed) return proceed;
  } else if (ids.includes("cancel")) {
    return "cancel";
  }
  return permissionOptionId(decision, ids);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
