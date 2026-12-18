/**
 * The Focused sidebar lists threads the way a chat inbox does: those waiting
 * on the user first, then those still working, then finished ones the user
 * has not opened yet, then the rest by last activity.
 */
export type ThreadStatusGroup = "needs-input" | "working" | "finished";

export const THREAD_STATUS_LABEL: Record<ThreadStatusGroup, string> = {
  "needs-input": "Needs you",
  working: "Working",
  finished: "Ready to review",
};

const RANK: Record<ThreadStatusGroup, number> = {
  "needs-input": 0,
  working: 1,
  finished: 2,
};

export function threadStatusGroup(
  id: string,
  sets: {
    needsInput: ReadonlySet<string>;
    working: ReadonlySet<string>;
    finished?: ReadonlySet<string>;
  },
): ThreadStatusGroup | undefined {
  if (sets.needsInput.has(id)) return "needs-input";
  if (sets.working.has(id)) return "working";
  if (sets.finished?.has(id)) return "finished";
  return undefined;
}

/**
 * Moves threads with a status ahead of the rest, keeping each run's order.
 * Pinned threads stay first, as the list pages from the top and the Pinned
 * group is built from what is shown.
 */
export function orderThreadsByStatus<
  T extends { id: string; pinned?: boolean },
>(
  threads: readonly T[],
  statusOf: (id: string) => ThreadStatusGroup | undefined,
): T[] {
  const rank = (thread: T) => {
    if (thread.pinned) return -1;
    const status = statusOf(thread.id);
    return status ? RANK[status] : 3;
  };
  return threads
    .map((thread, index) => ({ thread, index, rank: rank(thread) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.thread);
}
