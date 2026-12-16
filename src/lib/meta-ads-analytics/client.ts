// Meta Ads Analytics — browser client (read-only fetches).
// All dates are account-local YYYY-MM-DD computed in the SELECTED ad
// account's timezone (never the browser timezone for reporting bounds).

import { META_ADS_MAX_LOOKBACK_MONTHS, subtractMonths } from "./limits";

export type AdsDatePreset =
  | "today" | "yesterday" | "last7" | "last14" | "last30"
  | "thisMonth" | "lastMonth" | "maximum" | "custom";

export interface AdsRange {
  from: string;
  to: string;
  label: string;
}

function dayKeyInZone(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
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

/** Account-local YYYY-MM-DD for `daysAgo` days before now. */
export function accountLocalDay(daysAgo: number, timeZone: string, nowMs = Date.now()): string {
  const tz = validTimeZone(timeZone);
  const approx = Date.UTC(
    ...(() => {
      const p = dayKeyInZone(nowMs, tz).split("-").map(Number);
      return [p[0], p[1] - 1, p[2]] as [number, number, number];
    })(),
  );
  void approx;
  // Walk back whole local days using noon-anchored arithmetic.
  let key = dayKeyInZone(nowMs, tz);
  for (let i = 0; i < daysAgo; i++) {
    const [y, m, d] = key.split("-").map(Number);
    key = dayKeyInZone(Date.UTC(y, m - 1, d) - 12 * 3_600_000, tz);
  }
  return key;
}

function firstOfMonthKey(nowMs: number, tz: string): string {
  const [y, m] = dayKeyInZone(nowMs, tz).split("-").map(Number);
  return `${y}-${String(m).padStart(2, "0")}-01`;
}

function shiftMonth(key: string, delta: number, tz: string): { first: string; last: string } {
  const [y, m] = key.split("-").map(Number);
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  const first = `${ny}-${String(nm).padStart(2, "0")}-01`;
  // Last day: first of next month minus 12h, read back in tz.
  const [fy, fm] = [ny, nm];
  const nidx = fy * 12 + (fm - 1) + 1;
  const ny2 = Math.floor(nidx / 12);
  const nm2 = (nidx % 12) + 1;
  const nextFirst = Date.UTC(ny2, nm2 - 1, 1);
  void tz;
  const last = new Date(nextFirst - 12 * 3_600_000).toISOString().slice(0, 10);
  // Re-resolve in tz (month lengths are tz-independent for calendar dates).
  return { first, last };
}

export function resolveAdsRange(
  preset: AdsDatePreset,
  timeZone: string,
  customFrom?: string,
  customTo?: string,
  nowMs = Date.now(),
): AdsRange {
  const tz = validTimeZone(timeZone);
  const today = accountLocalDay(0, tz, nowMs);
  // Trailing presets end YESTERDAY (completed days only), matching Meta
  // Ads Manager semantics. "Today" has its own preset for the current day.
  const endWindow = accountLocalDay(1, tz, nowMs);
  switch (preset) {
    case "today":
      return { from: today, to: today, label: "Today" };
    case "yesterday": {
      const y = accountLocalDay(1, tz, nowMs);
      return { from: y, to: y, label: "Yesterday" };
    }
    case "last7":
      return { from: accountLocalDay(7, tz, nowMs), to: endWindow, label: "Last 7 Days" };
    case "last14":
      return { from: accountLocalDay(14, tz, nowMs), to: endWindow, label: "Last 14 Days" };
    case "last30":
      return { from: accountLocalDay(30, tz, nowMs), to: endWindow, label: "Last 30 Days" };
    case "thisMonth": {
      const first = firstOfMonthKey(nowMs, tz);
      return { from: first, to: today, label: "This Month" };
    }
    case "lastMonth": {
      const first = firstOfMonthKey(nowMs, tz);
      const { first: pf, last: pl } = shiftMonth(first, -1, tz);
      return { from: pf, to: pl, label: "Last Month" };
    }
    case "maximum": {
      // Full Meta history for the account: 37-month retention lookback
      // through today (today included — Maximum reports the current day
      // as well). Missing history backfills through the existing sync
      // and coverage mechanism; unsynced dates never render as zeros.
      const from = subtractMonths(today, META_ADS_MAX_LOOKBACK_MONTHS);
      return { from, to: today, label: "Maximum" };
    }
    case "custom": {
      const ok = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
      if (ok(customFrom) && ok(customTo) && (customFrom as string) <= (customTo as string)) {
        return { from: customFrom as string, to: customTo as string, label: "Custom" };
      }
      return { from: accountLocalDay(7, tz, nowMs), to: endWindow, label: "Last 7 Days" };
    }
  }
}

export interface AdsAccount {
  id: string;
  ad_account_id: string;
  account_name: string | null;
  currency: string | null;
  timezone: string | null;
  status: string;
  last_error: string | null;
  last_synced_at: string | null;
  has_scopes: boolean;
  /** Owner-picked account for Meta Ads Analytics (Settings → Meta). */
  is_selected: boolean;
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { cache: "no-store", signal });
  const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error((json && json.error) || "Request failed.");
  return json as T;
}

export function loadAdsAccounts(signal?: AbortSignal): Promise<{ accounts: AdsAccount[] }> {
  return getJson("/api/integrations/meta-ads-accounts/accounts", signal);
}

/**
 * The analytics account: the owner's explicit selection when present,
 * otherwise the single connected account, otherwise the first one.
 * Pure — same rule on the dashboard and in Settings.
 */
export function resolveSelectedAccount(accounts: AdsAccount[]): AdsAccount | null {
  if (accounts.length === 0) return null;
  return accounts.find((a) => a.is_selected) ?? accounts[0] ?? null;
}

/** Persist the owner's analytics-account choice (Settings → Meta). */
export function selectAdsAccount(adAccountId: string): Promise<{ ok: boolean; ad_account_id: string }> {
  return postManualJson("/api/integrations/meta-ads-accounts/select", {
    ad_account_id: adAccountId,
  });
}

export interface AdsOverview {
  spend: number | string | null;
  leads_onsite: number | string | null;
  leads_website: number | string | null;
  leads_total: number | string | null;
  cost_per_lead: number | string | null;
  impressions: number | string | null;
  reach_total: number | string | null;
  frequency: number | string | null;
  cpm: number | string | null;
  clicks_all: number | string | null;
  ctr_all: number | string | null;
  cpc_all: number | string | null;
  link_clicks: number | string | null;
  link_ctr: number | string | null;
  link_cpc: number | string | null;
  currency: string | null;
  timezone: string | null;
  last_synced_at: string | null;
  campaigns: number | string | null;
}

export function loadAdsOverview(
  params: { ad_account: string; from: string; to: string; campaign?: string | null },
  signal?: AbortSignal,
): Promise<{ overview: AdsOverview | null }> {
  const qs = new URLSearchParams({ ad_account: params.ad_account, from: params.from, to: params.to });
  if (params.campaign) qs.set("campaign", params.campaign);
  return getJson(`/api/meta-ads-analytics/overview?${qs.toString()}`, signal);
}

export interface AdsDay {
  day: string;
  spend: number | string | null;
  leads_onsite: number | string | null;
  cost_per_lead: number | string | null;
  impressions: number | string | null;
  reach: number | string | null;
  frequency: number | string | null;
}

/** Every YYYY-MM-DD key in [from, to] inclusive (calendar math, no DST drift). */
export function eachDayKey(from: string, to: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return [];
  const out: string[] = [];
  const endMs = Date.parse(`${to}T00:00:00Z`);
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= endMs; ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Display-only Indian date format (DD/MM/YYYY) for a YYYY-MM-DD key.
 * Pure string rearrangement — backend keys, API params, and sync logic
 * always stay YYYY-MM-DD. Invalid keys pass through unchanged.
 */
export function formatDisplayDate(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key ?? "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : key;
}

/**
 * Display-only "Last synced" timestamp: DD/MM/YYYY, hh:mm:ss AM/PM.
 * Parts are assembled from Intl with NO explicit timeZone, preserving
 * the viewer's existing local timezone exactly as the previous
 * toLocaleString() rendering did — only the date order changes.
 * Invalid timestamps pass through unchanged.
 */
export function formatLastSynced(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}/${get("month")}/${get("year")}, ${get("hour")}:${get("minute")}:${get("second")} ${get("dayPeriod")}`;
}

function toFiniteNumber(raw: unknown): number | null {
  const n = raw === null || raw === undefined || raw === "" ? null : Number(raw);
  return n === null || !Number.isFinite(n) ? null : n;
}

export interface StackCampaign {
  id: string;
  name: string | null;
}

/**
 * Top-N campaigns by a range metric, using only verified cached
 * aggregates. Filters out zero-activity campaigns so slots are never
 * wasted on flat series. Deterministic order: metric desc, id asc.
 */
export function pickTopCampaigns(
  rows: AdsCampaignRow[],
  metric: "spend" | "leads_onsite",
  n: number,
): StackCampaign[] {
  return rows
    .map((r) => ({
      id: String(r.campaign_id ?? ""),
      name: r.campaign_name ?? null,
      v: toFiniteNumber(r[metric]),
    }))
    .filter((c) => c.id !== "" && c.v !== null && (c.v as number) > 0)
    .sort((a, b) => (b.v as number) - (a.v as number) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, Math.max(0, n))
    .map(({ id, name }) => ({ id, name }));
}

export interface StackedDayRow {
  /** "8 Dec"-style label. */
  date: string;
  /** Account-grain total (Meta-computed, never recomputed here). */
  total: number | null;
  /** Per-campaign values keyed by campaign id. Null = gap. */
  values: Record<string, number | null>;
  /** "Other campaigns" remainder, or null when it cannot be computed
   *  cleanly (any input missing) or when there is no remainder bucket. */
  other: number | null;
}

/**
 * Stacked-chart rows: one point per calendar day with a per-campaign
 * breakdown drawn exclusively from cached rows.
 * - Uncovered scope: missing inputs stay null (gaps), including Other.
 * - Covered scope: missing inputs are verified zeros.
 * - Other = account total minus the shown segments, only when every
 *   input for the day is known; sub-cent rounding residue is absorbed,
 *   never shown as a negative sliver.
 * Never fabricates activity, never rewrites the account total.
 */
export function buildStackedDaily(args: {
  from: string;
  to: string;
  accountDays: AdsDay[];
  perCampaign: Record<string, AdsDay[]>;
  campaignIds: string[];
  metric: "spend" | "leads_onsite";
  formatDay: (key: string) => string;
  covered: boolean;
  hasOther: boolean;
  roundCents: boolean;
}): StackedDayRow[] {
  const acct = new Map<string, AdsDay>();
  for (const d of args.accountDays) {
    if (d && typeof d.day === "string" && !acct.has(d.day)) acct.set(d.day, d);
  }
  const camp = new Map<string, Map<string, AdsDay>>();
  for (const id of args.campaignIds) {
    const m = new Map<string, AdsDay>();
    for (const d of args.perCampaign[id] ?? []) {
      if (d && typeof d.day === "string" && !m.has(d.day)) m.set(d.day, d);
    }
    camp.set(id, m);
  }
  return eachDayKey(args.from, args.to).map((key) => {
    const total = toFiniteNumber(acct.get(key)?.[args.metric]) ?? (args.covered ? 0 : null);
    const values: Record<string, number | null> = {};
    for (const id of args.campaignIds) {
      values[id] = toFiniteNumber(camp.get(id)?.get(key)?.[args.metric]) ?? (args.covered ? 0 : null);
    }
    let other: number | null = null;
    if (args.hasOther && total !== null && args.campaignIds.every((id) => values[id] !== null)) {
      let rest = (total as number) - args.campaignIds.reduce((s, id) => s + (values[id] as number), 0);
      if (args.roundCents) rest = Math.round(rest * 100) / 100;
      other = rest < 0 ? 0 : rest;
    }
    return { date: args.formatDay(key), total, values, other };
  });
}

export function loadAdsDaily(
  params: { ad_account: string; from: string; to: string; campaign?: string | null },
  signal?: AbortSignal,
): Promise<{ days: AdsDay[] }> {
  const qs = new URLSearchParams({ ad_account: params.ad_account, from: params.from, to: params.to });
  if (params.campaign) qs.set("campaign", params.campaign);
  return getJson(`/api/meta-ads-analytics/daily?${qs.toString()}`, signal);
}

export interface AdsCampaignRow {
  campaign_id: string;
  campaign_name: string | null;
  status: string | null;
  spend: number | string | null;
  leads_onsite: number | string | null;
  cost_per_lead: number | string | null;
  impressions: number | string | null;
  reach: number | string | null;
  frequency: number | string | null;
  cpm: number | string | null;
  link_clicks: number | string | null;
  link_ctr: number | string | null;
  link_cpc: number | string | null;
  total_count: number | string | null;
}

export type CampaignVisibility = "all" | "active" | "paused" | "activity";

export function loadAdsCampaigns(
  params: {
    ad_account: string; from: string; to: string; search?: string | null;
    sort?: string; dir?: string; page?: number; page_size?: number;
    visibility?: CampaignVisibility;
  },
  signal?: AbortSignal,
): Promise<{ campaigns: AdsCampaignRow[]; total: number; page: number; page_size: number }> {
  const qs = new URLSearchParams({
    ad_account: params.ad_account, from: params.from, to: params.to,
    sort: params.sort ?? "spend", dir: params.dir ?? "desc",
    page: String(params.page ?? 1), page_size: String(params.page_size ?? 25),
    visibility: params.visibility ?? "all",
  });
  if (params.search) qs.set("search", params.search);
  return getJson(`/api/meta-ads-analytics/campaigns?${qs.toString()}`, signal);
}

export function loadAdsSyncStatus(
  adAccount: string,
  scope?: { from?: string; to?: string; level?: string; campaign?: string | null },
  signal?: AbortSignal,
): Promise<{ account: Record<string, unknown> | null; sync: ({ last_success_at?: string | null; status?: string; pending?: boolean; covered?: boolean | null; last_covered_from?: string | null; last_covered_to?: string | null; fresh?: boolean | null; stale_reason?: string | null; scope_synced_at?: string | null; scope_fetched_at?: string | null; refresh_request_id?: string | null; refresh_requested_at?: string | null; refresh_from?: string | null; refresh_to?: string | null; next_run_at?: string | null; last_error?: string | null }) | null }> {
  const qs = new URLSearchParams({ ad_account: adAccount });
  if (scope?.from) qs.set("from", scope.from);
  if (scope?.to) qs.set("to", scope.to);
  if (scope?.level) qs.set("level", scope.level);
  if (scope?.campaign) qs.set("campaign", scope.campaign);
  return getJson(`/api/meta-ads-analytics/sync-status?${qs.toString()}`, signal);
}

/**
 * On-demand coverage + freshness check: asks the server whether the exact
 * scope is fully cached AND fresh, and if not, queues precisely the
 * missing/stale span for the background worker. Never fetches Meta
 * directly; deduplicated per scope.
 */
export function requestAdsCoverage(
  adAccount: string,
  from: string,
  to: string,
): Promise<{ covered: boolean; fresh?: boolean | null; queued?: boolean; running?: boolean; last_synced_at?: string | null; stale_reason?: string | null }> {
  // Bounded: a stalled ensure request must surface as an error, never hang.
  return withTimeout(postManualJson(`/api/meta-ads-analytics/ensure`, {
      ad_account_id: adAccount,
      from,
      to,
  }), 30000, "Coverage request");
}

export async function postAdsRefresh(adAccount: string, from?: string, to?: string): Promise<{ queued?: boolean; pending?: boolean; cooldown?: boolean; running?: boolean; message?: string; retryInSec?: number; request_id?: string | null; requested_at?: string | null }> {
  const res = await fetch("/api/meta-ads-analytics/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ad_account_id: adAccount, ...(from && to ? { from, to } : {}) }),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) throw new Error(String((json as { error?: string } | null)?.error || "Refresh failed."));
  return json ?? {};
}

export interface LiveTodayResult {
  fresh?: boolean;
  queued?: boolean;
  pending?: boolean;
  running?: boolean;
  backoff?: boolean;
  deferred?: boolean;
  request_id?: string | null;
  requested_at?: string | null;
  last_success_at?: string | null;
  next_run_at?: string | null;
  message?: string;
}

/**
 * Near-real-time Today tick: asks the server to queue (deduped) and
 * immediately start a fresh Insights fetch for the account-local today
 * only. Never fetches Meta from the browser; 202 (queued/running) is a
 * normal outcome, not an error.
 */
export async function postLiveToday(adAccount: string): Promise<LiveTodayResult> {
  const res = await fetch("/api/meta-ads-analytics/live", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ad_account_id: adAccount }),
  });
  const json = (await res.json().catch(() => null)) as (LiveTodayResult & { error?: string }) | null;
  if (!res.ok) throw new Error(String(json?.error || "Live refresh failed."));
  return json ?? {};
}

export interface ManualDiscoveredAccount {
  id: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  account_status: number | null;
}

export interface ManualVerifyResult {
  valid: boolean;
  meta_user: { id: string; name: string | null };
  accounts: ManualDiscoveredAccount[];
  direct: ManualDiscoveredAccount | null;
  insights_ok: boolean;
}

async function postManualJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error((json && json.error) || "Request failed.");
  return json as T;
}

/**
 * Rejects if the wrapped promise does not settle in time. fetch() has no
 * built-in timeout: without this, one stalled request hangs the dashboard
 * on skeletons forever (indistinguishable from "still syncing").
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Verify a pasted System User token server-side (never stored here). */
export function verifyManualToken(
  accessToken: string,
  adAccountId?: string | null,
): Promise<ManualVerifyResult> {
  return postManualJson<ManualVerifyResult>("/api/integrations/meta-ads-accounts/manual-verify", {
    access_token: accessToken,
    ...(adAccountId ? { ad_account_id: adAccountId } : {}),
  });
}

/** Connect verified ad accounts with the verified token. */
export function connectManualAccounts(
  accessToken: string,
  adAccountIds: string[],
): Promise<{ connected: Array<{ ad_account_id: string; account_name: string | null }>; failed?: Array<{ ad_account_id: string; error: string }> }> {
  return postManualJson("/api/integrations/meta-ads-accounts/manual-connect", {
    access_token: accessToken,
    ad_account_ids: adAccountIds,
  });
}

/** Replace the stored token after server-side verification. */
export function updateManualToken(
  adAccountId: string,
  accessToken: string,
): Promise<{ ok: boolean; ad_account_id: string; account_name: string | null }> {
  return postManualJson("/api/integrations/meta-ads-accounts/update-token", {
    ad_account_id: adAccountId,
    access_token: accessToken,
  });
}

/** Live-probe a connected account with its stored token. */
export function verifyStoredConnection(adAccountId: string): Promise<{
  ok: boolean;
  account: { ad_account_id: string; account_name: string | null; currency: string | null; timezone: string | null; account_status: number | null };
  insights_ok: boolean;
}> {
  return postManualJson("/api/integrations/meta-ads-accounts/verify-connection", {
    ad_account_id: adAccountId,
  });
}
