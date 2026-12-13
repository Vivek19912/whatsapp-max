// Pure refresh policy (testable without I/O).
export const META_ADS_REFRESH_COOLDOWN_MS = 5 * 60_000;

export type RefreshDecision =
  | { action: "proceed" }
  | { action: "running"; message: string }
  | { action: "cooldown"; retryInSec: number; message: string };

export function evaluateRefresh(
  state: { status?: string | null; claimed_at?: string | null; last_success_at?: string | null } | null,
  nowMs: number,
): RefreshDecision {
  const running =
    !!state &&
    state.status === "running" &&
    !!state.claimed_at &&
    nowMs - Date.parse(state.claimed_at) < 10 * 60_000;
  if (running) {
    return { action: "running", message: "A synchronization is already running." };
  }
  if (state?.status === "succeeded" && state.last_success_at) {
    const age = nowMs - Date.parse(state.last_success_at);
    if (Number.isFinite(age) && age < META_ADS_REFRESH_COOLDOWN_MS) {
      return {
        action: "cooldown",
        retryInSec: Math.ceil((META_ADS_REFRESH_COOLDOWN_MS - age) / 1000),
        message: "Recently synchronized. Please wait a few minutes.",
      };
    }
  }
  return { action: "proceed" };
}
