import { useSyncExternalStore } from "react";
import {
  getHarnessAvailabilitySnapshot,
  hasProbedHarnessAvailability,
  isHarnessAvailable,
  subscribeHarnessAvailability,
} from "../../../integrations/harness/core/availability";
import { Ungroup } from "../../../shared/ui/icons";
import { relayReviewers } from "../model/relayReview";
import { HARNESS_TITLE, type HarnessId } from "../model/session";

/**
 * Sends a finished turn through the other big providers one after another
 * (for example Codex, then Gemini), each reviewing and fixing on disk.
 */
export function RelayReviewButton({
  from,
  onRelay,
}: {
  from: HarnessId;
  onRelay: () => void;
}) {
  useSyncExternalStore(
    subscribeHarnessAvailability,
    getHarnessAvailabilitySnapshot,
    getHarnessAvailabilitySnapshot,
  );
  const chain = relayReviewers(
    from,
    (id) => !hasProbedHarnessAvailability() || isHarnessAvailable(id),
  );
  if (chain.length === 0) return null;
  const label = `Relay review: ${chain.map((id) => HARNESS_TITLE[id]).join(", then ")}`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onRelay}
      className="rounded-md p-1 text-content/40 outline-none hover:bg-content/8 hover:text-content/70 focus-visible:ring-1 focus-visible:ring-accent"
    >
      <Ungroup className="size-3.5" strokeWidth={1.75} />
    </button>
  );
}
