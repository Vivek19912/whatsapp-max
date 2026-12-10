// Plus Workspace — diagnostic logging helpers (temporary, Phase 1 investigation).
//
// Pure functions only (no I/O, no secrets). The queue route calls these to
// emit sanitized, count-only diagnostics when PLUS_QUEUE_DEBUG=true.
// Disabled by default: isPlusQueueDebug() is false unless the env var is
// exactly the string "true".

export type PlusQueueEmptyReason =
  | "no-eligible-scope"
  | "no-candidates"
  | "all-unclaimed-or-unreadable";

/**
 * Whether diagnostic logging is enabled. Reads the env mapping passed in
 * (defaults to process.env) so the behaviour is unit-testable and the
 * production default is provably off.
 */
export function isPlusQueueDebug(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  return env.PLUS_QUEUE_DEBUG === "true";
}

/**
 * Classify why a queue request ends without a lead. Pure + total:
 * every empty path in queue/next maps to exactly one reason.
 */
export function resolveEmptyReason(state: {
  scopeBlocked: boolean;
  orderedCount: number;
}): PlusQueueEmptyReason {
  if (state.scopeBlocked) return "no-eligible-scope";
  if (state.orderedCount === 0) return "no-candidates";
  return "all-unclaimed-or-unreadable";
}
