import { useSyncExternalStore } from "react";

/**
 * Below this width the workspace keeps both sidebars closed by default, so a
 * small window (a laptop split screen, a 1366×768 display at 125 %) still
 * gives the conversation most of its width.
 */
export const NARROW_WINDOW_MAX_WIDTH = 1023;

const QUERY = `(max-width: ${NARROW_WINDOW_MAX_WIDTH}px)`;

function query(): MediaQueryList | null {
  return typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia(QUERY)
    : null;
}

function subscribe(onChange: () => void) {
  const list = query();
  list?.addEventListener("change", onChange);
  return () => list?.removeEventListener("change", onChange);
}

export function isNarrowWindow(): boolean {
  return query()?.matches ?? false;
}

export function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribe, isNarrowWindow, () => false);
}
