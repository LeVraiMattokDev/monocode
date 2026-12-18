/**
 * Which models a provider may run.
 *
 * Cursor's subscription covers its own Composer models and Grok. Claude, GPT
 * and Gemini models picked through Cursor are billed on top at API prices, so
 * Monocode never offers, resolves or sends them, and stops a Cursor turn whose
 * subagent runs on one of them.
 */

/** Model families Cursor may run, matched as words in the model id. */
export const CURSOR_ALLOWED_FAMILIES = ["composer", "grok"] as const;

const CURSOR_ALLOWED = new RegExp(
  `(?:^|[^a-z])(?:${CURSOR_ALLOWED_FAMILIES.join("|")})(?:[^a-z]|$)`,
);

/** Strips the `cursor:` catalog prefix and any `[setting=value]` suffix. */
function cursorSlug(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^cursor:/, "")
    .replace(/\[.*$/, "");
}

/** True when Cursor may run `model` (catalog id or native id). */
export function isCursorModelAllowed(
  model: string | null | undefined,
): boolean {
  if (!model) return false;
  return CURSOR_ALLOWED.test(cursorSlug(model));
}

/**
 * True when a Cursor subagent may run on `model`. A subagent without a model
 * of its own inherits the parent's, which is already allowed.
 */
export function isCursorSubagentModelAllowed(
  model: string | null | undefined,
): boolean {
  const slug = model ? cursorSlug(model) : "";
  if (!slug || slug === "inherit") return true;
  return isCursorModelAllowed(slug);
}

/** Keeps only the models Cursor may run. */
export function filterCursorModels<T extends { id: string; nativeId?: string }>(
  models: readonly T[],
): T[] {
  return models.filter((model) =>
    isCursorModelAllowed(model.nativeId ?? model.id),
  );
}

export function cursorModelRefusal(model: string): string {
  return `Cursor model "${cursorSlug(model)}" is blocked: Monocode only runs Composer and Grok through Cursor, because other models are billed at API prices.`;
}

export function cursorModelSwitchRefusal(model: string): string {
  return `Cursor did not confirm the switch to "${cursorSlug(model)}", so Monocode stopped the turn rather than let it run on another model.`;
}

/**
 * Sent ahead of the first prompt of every Cursor session so that Cursor's own
 * subagents stay on included models.
 */
export const CURSOR_SUBAGENT_POLICY = `<monocode_model_policy>
Only Composer and Grok models may run in this Cursor session. When you start a subagent or background task, leave its model unset (inherit) or pick a Composer or Grok model. Never choose a Claude, GPT, Gemini or "auto" model for any subagent.
</monocode_model_policy>`;
