import { AcpClient, type AcpHandlers } from "../../core/acp";
import {
  killChild,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import {
  geminiAcpFlagOrder,
  shouldRetryGeminiAcpFlag,
  type GeminiAcpFlag,
} from "./geminiProtocol";

export const GEMINI_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
};

/** The ACP flag each resolved binary accepted, so later spawns skip a retry. */
const acceptedFlag = new Map<string, GeminiAcpFlag>();

export type GeminiLaunch = {
  acp: AcpClient;
  init: unknown;
  flag: GeminiAcpFlag;
};

/**
 * Spawn `gemini --acp` and complete `initialize`. A CLI that rejects the flag
 * (it exits, or never answers) is respawned once with `--experimental-acp`.
 * `onExit` and `onStderr` only see the child that was finally kept.
 */
export async function launchGeminiAcp(input: {
  childId: string;
  path: string;
  cwd: string;
  handlers: AcpHandlers;
  initTimeoutMs: number;
  onExit?: (code: number | null) => void;
  onStderr?: (line: string) => void;
}): Promise<GeminiLaunch> {
  const flags = geminiAcpFlagOrder(acceptedFlag.get(input.path));
  let lastError: unknown;
  for (const [index, flag] of flags.entries()) {
    const acp = new AcpClient(input.childId, input.handlers);
    const attempt = { exited: false, started: false, stderr: [] as string[] };
    watchChild(
      input.childId,
      (line) => acp.pushLine(line),
      (code) => {
        if (attempt.started) {
          input.onExit?.(code);
          return;
        }
        attempt.exited = true;
        acp.close(new Error("Gemini CLI exited during startup"));
      },
      (line) => {
        if (!attempt.started) attempt.stderr.push(line);
        input.onStderr?.(line);
      },
    );
    try {
      await spawnChild(
        input.childId,
        input.path,
        [flag],
        input.cwd,
        undefined,
        "gemini",
      );
      const init = await acp.request<unknown>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: GEMINI_CLIENT_CAPABILITIES,
          clientInfo: { name: "monocode", version: "0.1.0" },
        },
        input.initTimeoutMs,
      );
      attempt.started = true;
      acceptedFlag.set(input.path, flag);
      return { acp, init, flag };
    } catch (error) {
      lastError = error;
      const detail = error instanceof Error ? error.message : String(error);
      const retry =
        index < flags.length - 1 &&
        shouldRetryGeminiAcpFlag({
          exited: attempt.exited,
          timedOut: /timed out/i.test(detail),
          stderr: attempt.stderr.join("\n"),
        });
      acp.close(error instanceof Error ? error : new Error(detail));
      unwatchChild(input.childId);
      await killChild(input.childId).catch(() => undefined);
      if (!retry) throw withStderr(error, attempt.stderr);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** An early exit says nothing useful on its own; Gemini's stderr does. */
function withStderr(error: unknown, stderr: string[]): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const tail = stderr
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join("\n");
  return new Error(
    tail && !detail.includes(tail) ? `${detail}\n${tail}` : detail,
  );
}

/** Test seam. */
export function resetGeminiAcpFlags(): void {
  acceptedFlag.clear();
}
