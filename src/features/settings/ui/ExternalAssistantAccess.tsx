import { useEffect, useState } from "react";
import {
  configureExternalAccess,
  externalMcpConfig,
  loadExternalAccessEnabled,
  setExternalAccessEnabled,
  type ExternalAccessInfo,
} from "../../agent-app/model/externalAccess";
import { playCue } from "../model/sounds";

/**
 * Lets an assistant outside MonoCode (any MCP client) list, read, start and
 * drive threads through `monocode mcp`.
 */
export function ExternalAssistantAccess() {
  const [enabled, setEnabled] = useState(loadExternalAccessEnabled);
  const [info, setInfo] = useState<ExternalAccessInfo | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    configureExternalAccess(true)
      .then((next) => live && setInfo(next))
      .catch((cause: unknown) => live && setError(String(cause)));
    return () => {
      live = false;
    };
  }, [enabled]);

  const toggle = async (next: boolean) => {
    setError("");
    setEnabled(next);
    playCue("switch");
    try {
      setInfo(await setExternalAccessEnabled(next));
    } catch (cause) {
      setError(String(cause));
    }
  };

  const config = info ? externalMcpConfig(info) : "";

  return (
    <section
      id="setting-external-assistants"
      data-setting-id="external-assistants"
      className="space-y-3 rounded-lg border border-content/10 p-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">External assistants</h2>
          <p className="mt-1 text-xs text-content/55">
            Let an assistant with MCP support list, read, start and follow up on
            your threads in every local project. It runs with the same checks as
            /operator and cannot delete threads.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="Allow external assistants"
          aria-checked={enabled}
          onClick={() => void toggle(!enabled)}
          className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${enabled ? "bg-accent" : "bg-content/20"}`}
        >
          <span
            className={`absolute top-0.5 size-4 rounded-full bg-white transition-[left] ${enabled ? "left-4.5" : "left-0.5"}`}
          />
        </button>
      </div>
      {enabled && config ? (
        <div className="space-y-2">
          <p className="text-xs text-content/55">
            Add this server to the assistant&apos;s MCP configuration. Access
            renews each time MonoCode starts and stops when you turn it off.
          </p>
          <pre className="overflow-x-auto rounded-md bg-content/5 p-3 font-mono text-[11.5px] leading-relaxed select-text">
            {config}
          </pre>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(config).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              });
            }}
            className="rounded-md border border-stroke px-3 py-1.5 text-xs hover:bg-content/5"
          >
            {copied ? "Copied" : "Copy configuration"}
          </button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      ) : null}
    </section>
  );
}
