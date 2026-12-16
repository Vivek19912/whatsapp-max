// Meta Ads Analytics — scope freshness (pure, testable).
//
// Coverage answers "was this date ever synced?" Freshness answers "is the
// cached value for this scope still trustworthy RIGHT NOW?" A covered
// today-morning zero must NOT block an afternoon re-sync: Meta reporting
// is intraday-mutable and attribution can land late.
//
// Rules (all use the connected ad account's timezone for "today"):
//   - Uncovered scope            → stale (needs sync), reason "missing".
//   - Scope including today      → fresh only when the newest successful
//     fetch for the scope is within TODAY_STALE_MINUTES. Genuine zeros
//     carry a fetch timestamp too (coverage synced_at), so they age out
//     exactly like non-zero values and never block future syncs.
//   - Scope overlapping the recent attribution window (last 3 local days,
//     excluding today which is handled above) → fresh only when the newest
//     fetch is within RECENT_STALE_HOURS (delayed reporting/attribution).
//   - Older historical scope     → fresh when covered (immutable).
//
// Empty scopes (verified zero, no daily rows) use the coverage ledger's
// last_synced_at as their fetch proof. Non-empty scopes use
// MAX(fetched_at) over the scope's daily rows. Callers pass whichever is
// newest as `newestFetchMs` (null when neither exists).

export const META_ADS_TODAY_STALE_MINUTES = 60;
export const META_ADS_RECENT_STALE_HOURS = 6;
/** Recent attribution-delay window in local days (today excluded). */
export const META_ADS_RECENT_WINDOW_DAYS = 3;
/** Auto-ensure re-queue throttle: at most one background queue per scope
 *  per window, so a stale today can never spin into a refresh loop. */
export const META_ADS_AUTO_ENSURE_THROTTLE_MS = 10 * 60_000;
/** Live Today auto-refresh cadence (browser ticks while the tab is
 *  visible): one fresh Insights fetch per minute for the Today scope. */
export const META_ADS_LIVE_INTERVAL_MS = 60_000;
/** Server-side live dedupe guard: a successful fetch younger than this
 *  satisfies every concurrent tab/user tick — no second queue, no second
 *  Meta call. Shorter than the 60s cadence so normal ticks never block. */
export const META_ADS_LIVE_MIN_REFETCH_MS = 45_000;

export type FreshnessReason =
  | "fresh"
  | "missing"
  | "today-stale"
  | "recent-stale";

export interface ScopeFreshness {
  fresh: boolean;
  needsSync: boolean;
  reason: FreshnessReason;
}

function dayKeyInZone(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}

function validTimeZone(tz: string): string {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/** Account-local YYYY-MM-DD for today. Pure. */
export function freshnessTodayKey(timeZone: string, nowMs = Date.now()): string {
  return dayKeyInZone(nowMs, validTimeZone(timeZone));
}

/** True when the scope includes the account-local today. */
export function scopeIncludesToday(from: string, to: string, todayKey: string): boolean {
  return from <= todayKey && todayKey <= to;
}

/** True when the scope overlaps [today-3, today-1] (attribution window). */
export function scopeOverlapsRecent(from: string, to: string, todayKey: string): boolean {
  const endMs = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(endMs)) return false;
  const windowStart = new Date(endMs - META_ADS_RECENT_WINDOW_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const windowEnd = new Date(endMs - 86_400_000).toISOString().slice(0, 10);
  return from <= windowEnd && windowStart <= to;
}

export function evaluateScopeFreshness(args: {
  covered: boolean | null | undefined;
  from: string;
  to: string;
  todayKey: string;
  /** Newest successful fetch for the scope (daily MAX(fetched_at) or
   *  coverage synced_at for empty scopes). Null = never fetched. */
  newestFetchMs: number | null;
  nowMs?: number;
}): ScopeFreshness {
  const nowMs = args.nowMs ?? Date.now();
  if (!args.covered) {
    return { fresh: false, needsSync: true, reason: "missing" };
  }
  const newest = args.newestFetchMs;
  if (newest == null || !Number.isFinite(newest)) {
    // Covered but no fetch proof (legacy rows): treat as stale so the
    // worker re-proves the scope once, then it becomes fresh.
    return { fresh: false, needsSync: true, reason: "missing" };
  }
  const ageMs = nowMs - newest;
  if (scopeIncludesToday(args.from, args.to, args.todayKey)) {
    if (ageMs <= META_ADS_TODAY_STALE_MINUTES * 60_000) {
      return { fresh: true, needsSync: false, reason: "fresh" };
    }
    return { fresh: false, needsSync: true, reason: "today-stale" };
  }
  if (scopeOverlapsRecent(args.from, args.to, args.todayKey)) {
    if (ageMs <= META_ADS_RECENT_STALE_HOURS * 3_600_000) {
      return { fresh: true, needsSync: false, reason: "fresh" };
    }
    return { fresh: false, needsSync: true, reason: "recent-stale" };
  }
  return { fresh: true, needsSync: false, reason: "fresh" };
}

/** Parse an ISO timestamp to ms, null on garbage. */
export function parseFetchMs(raw: unknown): number | null {
  if (typeof raw !== "string" || raw === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
