import { describe, expect, it } from "vitest";
import type { Block, HarnessId } from "./session";
import {
  buildRelayReviewPrompt,
  buildRelayReviewRequest,
  relayReviewers,
} from "./relayReview";

const turn: Block[] = [
  { id: "u", role: "user", text: "Add a login form" },
  { id: "a", role: "assistant", text: "Added the form in src/login.tsx" },
];

const all = () => true;

describe("relayReviewers", () => {
  it("leaves out the provider that wrote the turn", () => {
    expect(relayReviewers("claude", all)).not.toContain("claude");
    expect(relayReviewers("codex", all)).toContain("claude");
  });

  it("keeps only installed providers", () => {
    const onlyCodex = (id: HarnessId) => id === "codex";
    expect(relayReviewers("claude", onlyCodex)).toEqual(["codex"]);
    expect(relayReviewers("codex", onlyCodex)).toEqual([]);
  });

  it("never includes providers outside the big three", () => {
    for (const id of relayReviewers("cursor", all)) {
      expect(["claude", "codex", "gemini"]).toContain(id);
    }
  });
});

describe("buildRelayReviewPrompt", () => {
  it("states the step and carries earlier findings", () => {
    const prompt = buildRelayReviewPrompt({
      from: "claude",
      turn,
      cwd: "/repo",
      step: 2,
      of: 2,
      earlier: [{ harness: "codex", report: "Fixed a missing label." }],
    });
    expect(prompt).toContain("reviewer 2 of 2");
    expect(prompt).toContain("## Earlier reviews");
    expect(prompt).toContain("Fixed a missing label.");
    expect(prompt).toContain("Add a login form");
  });

  it("omits the earlier section on the first step", () => {
    const prompt = buildRelayReviewPrompt({
      from: "claude",
      turn,
      cwd: "/repo",
      step: 1,
      of: 2,
      earlier: [],
    });
    expect(prompt).not.toContain("## Earlier reviews");
  });
});

describe("buildRelayReviewRequest", () => {
  it("credits the card to the previous reviewer", () => {
    const first = buildRelayReviewRequest({
      from: "claude",
      to: "codex",
      turn,
      cwd: "/repo",
      step: 1,
      of: 2,
      earlier: [],
    });
    const second = buildRelayReviewRequest({
      from: "claude",
      to: "claude",
      turn,
      cwd: "/repo",
      step: 2,
      of: 2,
      earlier: [{ harness: "codex", report: "ok" }],
    });
    expect(first.options.secondOpinion.from).toBe("claude");
    expect(second.options.secondOpinion.from).toBe("codex");
  });
});
