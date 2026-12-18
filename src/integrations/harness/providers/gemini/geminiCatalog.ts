import { homeDir } from "../../../../platform/tauri/fs";
import {
  setHarnessModels,
  type AgentModel,
} from "../../../../features/sessions/model/models";
import type { AcpClient } from "../../core/acp";
import { killChild, resolveGeminiBinary, unwatchChild } from "../../core/child";
import { launchGeminiAcp } from "./geminiLaunch";
import { modelsFromGeminiSession } from "./geminiProtocol";

const PROBE_ID = "monocode-gemini-probe";
const DISCOVERY_TIMEOUT_MS = 45_000;
const REQUEST_TIMEOUT_MS = 20_000;

let inflight: Promise<void> | null = null;

export function refreshGeminiCatalog(): Promise<void> {
  if (inflight) return inflight;
  inflight = discoverGeminiModels()
    .then((models) => {
      if (models.length > 0) setHarnessModels("gemini", models);
    })
    .catch((error: unknown) => {
      console.debug("[monocode] gemini catalog", error);
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * Gemini lists its models only on a session, so open one and drop it. The
 * probe never calls `authenticate`: an unsigned CLI simply yields no models
 * and the bundled `auto` entry stays.
 */
export async function discoverGeminiModels(
  workingDirectory?: string,
): Promise<AgentModel[]> {
  const { path } = await resolveGeminiBinary();
  const cwd = workingDirectory ?? (await homeDir());
  const probeId = `${PROBE_ID}-${crypto.randomUUID()}`;
  let acp: AcpClient | null = null;

  const stop = async () => {
    acp?.close();
    unwatchChild(probeId);
    await killChild(probeId).catch(() => undefined);
  };

  try {
    return await withTimeout(
      DISCOVERY_TIMEOUT_MS,
      async () => {
        const launched = await launchGeminiAcp({
          childId: probeId,
          path,
          cwd,
          initTimeoutMs: REQUEST_TIMEOUT_MS,
          handlers: {
            onRequest: (id, method) => {
              void acp
                ?.respondError(id, {
                  code: -32601,
                  message: `Method not found: ${method}`,
                })
                .catch(() => undefined);
            },
          },
          onExit: () => acp?.close(new Error("Gemini catalog probe exited")),
        });
        acp = launched.acp;
        const created = await launched.acp.request<unknown>(
          "session/new",
          { cwd, mcpServers: [] },
          REQUEST_TIMEOUT_MS,
        );
        return modelsFromGeminiSession(created);
      },
      () => {
        void stop();
      },
    );
  } finally {
    await stop();
  }
}

function withTimeout<T>(
  ms: number,
  run: () => Promise<T>,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error("Gemini model discovery timed out"));
    }, ms);
    void run().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
