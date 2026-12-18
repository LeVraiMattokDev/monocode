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
 * Map MonoCode access levels onto Gemini approval modes, choosing only ids the
 * session advertised. Returns null when it advertised none, so an older CLI
 * without `session/set_mode` is never sent one. Throws when it advertised
 * modes but none that grants no more than the chosen access: yolo approves
 * every tool, so only Full access may ever land on it.
 */
export function geminiModeId(
  runtimeMode: RuntimeMode,
  planning: boolean,
  available: readonly string[],
): string | null {
  if (available.length === 0) return null;
  const pick = (...wanted: string[]) => {
    for (const want of wanted) {
      const hit = available.find((id) => normalizeMode(id) === want);
      if (hit) return hit;
    }
    return undefined;
  };
  const access = geminiAccessMode(runtimeMode);
  // Without a native plan mode, `default` plus client-side denial of
  // non-read permissions keeps a planning turn read-only.
  const chosen = planning
    ? pick("plan", "default")
    : access === "supervised"
      ? pick("default")
      : access === "auto-accept-edits"
        ? pick("autoedit", "default")
        : pick("yolo", "autoedit", "default");
  if (!chosen) throw new Error(geminiNoModeMessage(available));
  return chosen;
}

export function geminiNoModeMessage(available: readonly string[]): string {
  return `Gemini CLI offers no approval mode that matches this access level (it offers ${available.join(", ")}), so MonoCode stopped the turn instead of granting more access. Pick Full access to allow every tool.`;
}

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
