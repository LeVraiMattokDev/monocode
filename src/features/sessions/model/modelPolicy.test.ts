import { afterEach, describe, expect, it } from "vitest";
import {
  filterCursorModels,
  isCursorModelAllowed,
  isCursorSubagentModelAllowed,
} from "./modelPolicy";
import {
  modelsFor,
  resetHarnessModelOverlays,
  resolveModel,
  setHarnessModels,
} from "./models";

afterEach(() => resetHarnessModelOverlays());

describe("Cursor model policy", () => {
  it("allows Composer and Grok models only", () => {
    for (const model of [
      "composer-2.5",
      "cursor:composer-2",
      "grok-4.6",
      "cursor:grok-code-fast-1",
      "composer-2.5[fast=true]",
    ])
      expect(isCursorModelAllowed(model), model).toBe(true);
    for (const model of [
      "gpt-5.4",
      "cursor:claude-sonnet-4-6",
      "claude-4.5-opus-high-thinking",
      "gemini-3-pro",
      "auto",
      "default",
      "o3",
      "sonnet-4.5",
      "",
      "groking",
    ])
      expect(isCursorModelAllowed(model), model).toBe(false);
  });

  it("lets subagents inherit the parent model but not pick another family", () => {
    expect(isCursorSubagentModelAllowed(undefined)).toBe(true);
    expect(isCursorSubagentModelAllowed("inherit")).toBe(true);
    expect(isCursorSubagentModelAllowed("grok-4.6")).toBe(true);
    expect(isCursorSubagentModelAllowed("claude-sonnet-4-6")).toBe(false);
    expect(isCursorSubagentModelAllowed("gpt-5.4")).toBe(false);
    expect(isCursorSubagentModelAllowed("auto")).toBe(false);
  });

  it("filters catalogs and never offers a blocked Cursor model", () => {
    expect(
      filterCursorModels([
        { id: "cursor:gpt-5.4", nativeId: "gpt-5.4" },
        { id: "cursor:composer-2.5", nativeId: "composer-2.5" },
      ]),
    ).toEqual([{ id: "cursor:composer-2.5", nativeId: "composer-2.5" }]);

    expect(
      modelsFor("cursor").every((model) =>
        isCursorModelAllowed(model.nativeId ?? model.id),
      ),
    ).toBe(true);

    setHarnessModels("cursor", [
      {
        id: "cursor:gpt-5.4",
        harness: "cursor",
        name: "GPT",
        nativeId: "gpt-5.4",
      },
      {
        id: "cursor:grok-4.6",
        harness: "cursor",
        name: "Grok 4.6",
        nativeId: "grok-4.6",
      },
    ]);
    expect(modelsFor("cursor").map((model) => model.id)).toEqual([
      "cursor:grok-4.6",
    ]);
  });

  it("moves a saved Claude, GPT or Gemini choice back to an allowed model", () => {
    for (const saved of [
      "cursor:claude-sonnet-4-6",
      "cursor:gpt-5.4",
      "cursor:gemini-3-pro",
      "cursor:auto",
    ]) {
      const model = resolveModel("cursor", saved);
      expect(model.harness).toBe("cursor");
      expect(isCursorModelAllowed(model.nativeId ?? model.id), saved).toBe(
        true,
      );
    }
    expect(resolveModel("cursor", "cursor:grok-4.6").id).toBe(
      "cursor:grok-4.6",
    );
  });
});
