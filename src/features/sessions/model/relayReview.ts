import { limitSection } from "../../../shared/lib/jsonText";
import {
  buildSecondOpinionCard,
  buildSecondOpinionPrompt,
  turnEditedFiles,
  turnReport,
  turnUserRequest,
} from "./secondOpinion";
import {
  HARNESSES,
  HARNESS_TITLE,
  type Block,
  type HarnessId,
} from "./session";

/**
 * A relay review hands one finished turn to the other big providers in turn:
 * each reviews what is on disk, fixes what it agrees is wrong, and passes its
 * findings to the next. With Claude, ChatGPT (Codex) and Gemini, any of the
 * three can write and the other two review.
 */
export const RELAY_PROVIDERS = ["claude", "codex", "gemini"] as const;

export const RELAY_REVIEW_TITLE = "Relay review";

const EARLIER_LIMIT = 700;

/** The reviewers, in order, for a turn written by `from`. */
export function relayReviewers(
  from: HarnessId,
  installed: (id: HarnessId) => boolean,
): HarnessId[] {
  return RELAY_PROVIDERS.filter(
    (id): id is (typeof RELAY_PROVIDERS)[number] & HarnessId =>
      (HARNESSES as readonly string[]).includes(id) &&
      id !== from &&
      installed(id as HarnessId),
  );
}

export type RelayFinding = { harness: HarnessId; report: string };

export function buildRelayReviewPrompt(input: {
  from: HarnessId;
  turn: Block[];
  cwd: string;
  step: number;
  of: number;
  earlier: RelayFinding[];
}): string {
  const base = buildSecondOpinionPrompt({
    from: input.from,
    userRequest: turnUserRequest(input.turn),
    report: turnReport(input.turn),
    files: turnEditedFiles(input.turn, input.cwd),
  });
  const header = `You are reviewer ${input.step} of ${input.of} in a relay review. Earlier reviewers may already have changed files; build on their fixes instead of reverting them, and end with a short list of what you changed and what you would still flag.`;
  const earlier = input.earlier
    .filter((finding) => finding.report.trim())
    .map(
      (finding) =>
        `### ${HARNESS_TITLE[finding.harness]}\n${limitSection(finding.report.trim(), EARLIER_LIMIT)}`,
    );
  return [
    header,
    base,
    ...(earlier.length ? [`## Earlier reviews\n${earlier.join("\n\n")}`] : []),
  ].join("\n\n");
}

export function buildRelayReviewRequest(input: {
  from: HarnessId;
  to: HarnessId;
  turn: Block[];
  cwd: string;
  step: number;
  of: number;
  earlier: RelayFinding[];
}) {
  const userRequest = turnUserRequest(input.turn);
  return {
    prompt: buildRelayReviewPrompt(input),
    options: {
      secondOpinion: buildSecondOpinionCard({
        from: input.earlier[input.earlier.length - 1]?.harness ?? input.from,
        to: input.to,
        userRequest,
        files: turnEditedFiles(input.turn, input.cwd),
      }),
    },
  };
}
