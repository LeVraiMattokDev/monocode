import { describe, expect, it } from "vitest";
import {
  geminiAccessMode,
  geminiAcpFlagOrder,
  geminiAcpFlagRejected,
  geminiAvailableModeIds,
  geminiAvailableModelIds,
  geminiCurrentModeId,
  geminiCurrentModelId,
  geminiModeId,
  geminiNoModeMessage,
  geminiModelName,
  geminiPermissionOptionId,
  geminiPromptBlocks,
  geminiSessionId,
  geminiStartupError,
  modelsFromGeminiSession,
  shouldRetryGeminiAcpFlag,
} from "./geminiProtocol";

const ALL_MODES = ["default", "autoEdit", "yolo", "plan"];

describe("Gemini ACP protocol", () => {
  it("maps access modes onto the approval modes Gemini advertises", () => {
    expect(geminiModeId("supervised", false, ALL_MODES)).toBe("default");
    expect(geminiModeId("auto-accept-edits", false, ALL_MODES)).toBe(
      "autoEdit",
    );
    // Auto never approves every tool: only Full access gets yolo.
    expect(geminiModeId("auto", false, ALL_MODES)).toBe("autoEdit");
    expect(geminiModeId("full-access", false, ALL_MODES)).toBe("yolo");
    expect(geminiModeId("full-access", true, ALL_MODES)).toBe("plan");
  });

  it("falls back to default when a mode is not advertised", () => {
    const basic = ["default", "autoEdit"];
    expect(geminiModeId("full-access", false, basic)).toBe("autoEdit");
    expect(geminiModeId("supervised", true, basic)).toBe("default");
    expect(geminiModeId("auto-accept-edits", false, ["default"])).toBe(
      "default",
    );
    // Other spellings still resolve to the id the session actually sent.
    expect(
      geminiModeId("auto-accept-edits", false, ["default", "auto_edit"]),
    ).toBe("auto_edit");
  });

  it("never lands on yolo unless Full access was chosen", () => {
    for (const [mode, planning] of [
      ["supervised", false],
      ["auto", false],
      ["auto-accept-edits", false],
      ["full-access", true],
    ] as const) {
      expect(() => geminiModeId(mode, planning, ["yolo"])).toThrow(
        /needs one of Gemini CLI's approval modes/,
      );
    }
    expect(geminiModeId("full-access", false, ["yolo"])).toBe("yolo");
    // A supervised turn never takes autoEdit's extra access either.
    expect(() =>
      geminiModeId("supervised", false, ["autoEdit", "yolo"]),
    ).toThrow();
    expect(() => geminiModeId("supervised", false, ["custom"])).toThrow();
  });

  it("refuses a session stuck in an unsuitable mode with none to choose from", () => {
    // currentModeId: "yolo" and no selectable modes.
    expect(() => geminiModeId("supervised", false, [], "yolo")).toThrow(
      /is in yolo mode and offers no other/,
    );
    expect(() => geminiModeId("auto", false, [], "yolo")).toThrow();
    expect(() => geminiModeId("full-access", true, [], "yolo")).toThrow();
    expect(() => geminiModeId("supervised", false, [], "autoEdit")).toThrow();
    // Full access accepts it, and a suitable or unreported mode passes.
    expect(geminiModeId("full-access", false, [], "yolo")).toBeNull();
    expect(geminiModeId("supervised", false, [], "default")).toBeNull();
    expect(geminiModeId("supervised", true, [], "plan")).toBeNull();
    expect(geminiModeId("supervised", false, [], undefined)).toBeNull();
  });

  it("names the modes the requested turn is missing", () => {
    const planning = geminiNoModeMessage("full-access", true, ["yolo"]);
    expect(planning).toContain("A planning turn needs one of");
    expect(planning).toContain("plan, default");
    expect(planning).toContain("offers only yolo");
    expect(planning).not.toMatch(/Full access/i);
    const supervised = geminiNoModeMessage("supervised", false, [], "yolo");
    expect(supervised).toContain("A turn with Supervised access");
    expect(supervised).toContain("default, plan");
    expect(supervised).not.toMatch(/Pick Full access/i);
    // Modes are spelled the way Gemini CLI spells them.
    expect(geminiNoModeMessage("auto", false, ["yolo"])).toContain(
      "autoEdit, default, plan",
    );
  });

  it("sends no mode to a session that advertised none", () => {
    expect(geminiModeId("full-access", false, [])).toBeNull();
    expect(geminiModeId("supervised", true, [])).toBeNull();
  });

  it("reads advertised and current modes from session/new", () => {
    const setup = {
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "autoEdit", name: "Auto Edit" },
          { id: "autoEdit", name: "duplicate" },
          { id: "yolo", name: "YOLO" },
        ],
      },
    };
    expect(geminiAvailableModeIds(setup)).toEqual([
      "default",
      "autoEdit",
      "yolo",
    ]);
    expect(geminiCurrentModeId(setup)).toBe("default");
    expect(geminiAvailableModeIds({})).toEqual([]);
  });

  it("reads Gemini model state and puts its current model first", () => {
    const setup = {
      sessionId: "gemini-session-1",
      models: {
        currentModelId: "gemini-2.5-pro",
        availableModels: [
          { modelId: "auto", name: "Auto" },
          { modelId: "gemini-2.5-pro", name: "gemini-2.5-pro" },
          { modelId: "gemini-2.5-pro", name: "duplicate" },
          { modelId: "gemini-2.5-flash" },
          { name: "missing id" },
        ],
      },
    };

    expect(geminiSessionId(setup)).toBe("gemini-session-1");
    expect(geminiCurrentModelId(setup)).toBe("gemini-2.5-pro");
    expect(modelsFromGeminiSession(setup)).toEqual([
      {
        id: "gemini:gemini-2.5-pro",
        harness: "gemini",
        name: "gemini-2.5-pro",
        nativeId: "gemini-2.5-pro",
      },
      { id: "gemini:auto", harness: "gemini", name: "Auto", nativeId: "auto" },
      {
        id: "gemini:gemini-2.5-flash",
        harness: "gemini",
        name: "Gemini 2.5 Flash",
        nativeId: "gemini-2.5-flash",
      },
    ]);
    expect(geminiAvailableModelIds(setup)).toEqual([
      "auto",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
    ]);
  });

  it("accepts snake-case ACP response fields", () => {
    const setup = {
      session_id: "gemini-session-2",
      models: {
        current_model_id: "gemini-3-pro-preview",
        available_models: [{ model_id: "gemini-3-pro-preview" }],
      },
      modes: {
        current_mode_id: "yolo",
        available_modes: [{ id: "yolo" }],
      },
    };
    expect(geminiSessionId(setup)).toBe("gemini-session-2");
    expect(modelsFromGeminiSession(setup)[0]).toMatchObject({
      nativeId: "gemini-3-pro-preview",
      name: "Gemini 3 Pro Preview",
    });
    expect(geminiCurrentModeId(setup)).toBe("yolo");
    expect(geminiAvailableModeIds(setup)).toEqual(["yolo"]);
  });

  it("returns no models when the session lists none", () => {
    expect(modelsFromGeminiSession({ sessionId: "s" })).toEqual([]);
    expect(modelsFromGeminiSession(null)).toEqual([]);
    expect(geminiModelName("auto")).toBe("Auto");
  });

  it("tries --acp first, then --experimental-acp, preferring what worked", () => {
    expect(geminiAcpFlagOrder()).toEqual(["--acp", "--experimental-acp"]);
    expect(geminiAcpFlagOrder("--experimental-acp")).toEqual([
      "--experimental-acp",
      "--acp",
    ]);
  });

  it("recognises a rejected ACP flag on stderr", () => {
    expect(geminiAcpFlagRejected("Unknown argument: acp")).toBe(true);
    expect(geminiAcpFlagRejected("Unknown arguments: acp, foo")).toBe(true);
    expect(
      geminiAcpFlagRejected("error: unrecognized option '--experimental-acp'"),
    ).toBe(true);
    expect(geminiAcpFlagRejected("Loaded cached credentials.")).toBe(false);
    expect(geminiAcpFlagRejected("Unknown argument: --model")).toBe(false);
  });

  it("retries the other flag only when ACP never started", () => {
    expect(
      shouldRetryGeminiAcpFlag({ exited: true, timedOut: false, stderr: "" }),
    ).toBe(true);
    expect(
      shouldRetryGeminiAcpFlag({ exited: false, timedOut: true, stderr: "" }),
    ).toBe(true);
    expect(
      shouldRetryGeminiAcpFlag({
        exited: false,
        timedOut: false,
        stderr: "Unknown argument: acp",
      }),
    ).toBe(true);
    // A JSON-RPC error means ACP is running; the other flag cannot help.
    expect(
      shouldRetryGeminiAcpFlag({ exited: false, timedOut: false, stderr: "" }),
    ).toBe(false);
  });

  it("picks Gemini permission options by their ACP kind", () => {
    const options = [
      { optionId: "proceed_always", kind: "allow_always", name: "Always" },
      { optionId: "proceed_once", kind: "allow_once", name: "Allow" },
      { optionId: "cancel", kind: "reject_once", name: "Reject" },
    ];
    expect(geminiPermissionOptionId("allow", options)).toBe("proceed_once");
    expect(geminiPermissionOptionId("deny", options)).toBe("cancel");
    // Without kinds, Gemini's own ids still win over generic guesses.
    expect(
      geminiPermissionOptionId("allow", [
        { optionId: "cancel" },
        { optionId: "proceed_once" },
      ]),
    ).toBe("proceed_once");
    expect(geminiPermissionOptionId("deny", [{ optionId: "cancel" }])).toBe(
      "cancel",
    );
    expect(
      geminiPermissionOptionId("allow", [{ optionId: "allow_once" }]),
    ).toBe("allow_once");
  });

  it("uses standard ACP text and image prompt blocks", () => {
    expect(
      geminiPromptBlocks("  inspect this  ", [
        {
          id: "image-1",
          name: "screen.png",
          mimeType: "image/png",
          kind: "image",
          size: 4,
          data: "AAAA",
        },
      ]),
    ).toEqual([
      { type: "text", text: "inspect this" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
  });

  it("adds sign-in help to credential errors", () => {
    const error = geminiStartupError(new Error("Authentication required"));
    expect(error.message).toContain("Authentication required");
    expect(error.message).toContain("Run `gemini` once");
    expect(geminiStartupError(new Error("initialize timed out")).message).toBe(
      "Gemini CLI did not start. Run `gemini` once in a terminal to sign in with Google (or choose GEMINI_API_KEY there), then retry.",
    );
  });
});

describe("geminiAccessMode", () => {
  it("keeps auto from approving commands", () => {
    expect(geminiAccessMode("auto")).toBe("auto-accept-edits");
    expect(geminiAccessMode("full-access")).toBe("full-access");
    expect(geminiAccessMode("supervised")).toBe("supervised");
  });
});
