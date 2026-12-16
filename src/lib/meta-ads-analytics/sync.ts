// ============================================================
// Meta Ads Analytics — server-side sync engine.
//
// Dashboard reads caches, never Meta. One bounded run per
// (account, ad account): account+campaign daily grain, account+
// campaign period rows. Ad set/ad level explicitly out of scope.
// Stale/failed data never overwrites a complete snapshot with zeros.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { extractLeadActions, parseAdsAmount, parseAdsInt } from "./insights";
import { MetaAdsGraphError } from "./graph-client";
import { getAdsConnectionToken, markAdsNeedsReauth } from "./store";
import { normalizeManualActId } from "./manual";
import { META_ADS_FETCH_SLICE_DAYS, META_ADS_MAX_RANGE_DAYS, splitRangeByDays } from "./limits";
import { META_ADS_ATTRIBUTION_KEY, metaAdsReportingParams, type MetaAdsAnalyticsConfig } from "./config";

export const META_ADS_SYNC_WINDOW_DAYS = 37;
export const META_ADS_INITIAL_BACKFILL_DAYS = 30;
export const META_ADS_RECENT_RESYNC_DAYS = 3;
export const META_ADS_MAX_PAGES = 20;
export const META_ADS_CLAIM_TTL_MS = 10 * 60_000;
export const META_ADS_MAX_BACKOFF_MIN = 240;

/** Accounts processed per worker run (env-overridable, hard cap 5). */
export function syncWorkerLimit(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.META_ADS_SYNC_MAX_ACCOUNTS ?? "", 10);
  if (!Number.isFinite(n)) return 2;
  return Math.min(5, Math.max(1, Math.floor(n)));
}

/** Regular per-account sync interval in minutes (env-overridable). */
export function syncIntervalMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.META_ADS_SYNC_INTERVAL_MINUTES ?? "", 10);
  if (!Number.isFinite(n)) return 60;
  return Math.min(24 * 60, Math.max(15, Math.floor(n)));
}

/** Thrown when this worker lost its claim or the connection was revoked. */
export class StaleWorkerError extends Error {
  constructor(message = "Sync claim lost or connection revoked.") {
    super(message);
    this.name = "StaleWorkerError";
  }
}

function dayKeyInZone(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}

function startOfDayUtcMs(dayKey: string, timeZone: string): number {
  const [y, m, d] = dayKey.split("-").map(Number);
  const approx = Date.UTC(y, m - 1, d);
  const offsetAt = (t: number): number => {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(new Date(t));
    const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? NaN);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second")) - t;
  };
  return approx - offsetAt(approx + 43_200_000);
}

/** Account-local YYYY-MM-DD for `daysAgo` days before now. */
export function accountLocalDay(daysAgo: number, timeZone: string, nowMs = Date.now()): string {
  let tz = "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    tz = timeZone;
  } catch {
    tz = "UTC";
  }
  const key = dayKeyInZone(nowMs, tz);
  return dayKeyInZone(startOfDayUtcMs(key, tz) - daysAgo * 86_400_000, tz);
}

export interface SyncRange {
  from: string;
  to: string;
}

/** Inclusive local-date window [days, 0] for initial/backfill syncs. */
export function backfillRange(days: number, timeZone: string, nowMs = Date.now()): SyncRange {
  return { from: accountLocalDay(days, timeZone, nowMs), to: accountLocalDay(0, timeZone, nowMs) };
}

interface DailyRow {
  account_id: string;
  ad_account_id: string;
  date_start: string;
  level: string;
  object_id: string;
  object_name: string | null;
  spend: number | null;
  impressions: number | null;
  reach: number | null;
  frequency: number | null;
  clicks: number | null;
  ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  inline_link_clicks: number | null;
  inline_link_click_ctr: number | null;
  cost_per_inline_link_click: number | null;
  leads_onsite: number | null;
  leads_website: number | null;
  leads_total: number | null;
  cost_per_lead: number | null;
  actions: unknown[];
  cost_per_action_type: unknown[];
  attribution: string;
  currency: string | null;
  timezone: string;
  fetched_at: string;
}

function toDailyRow(
  accountId: string,
  adAccountId: string,
  level: "account" | "campaign",
  objectId: string,
  objectName: string | null,
  day: Record<string, unknown> | null,
  dateStart: string,
  currency: string | null,
  timezone: string,
  attribution: string,
): DailyRow | null {
  if (!day) return null;
  const spend = parseAdsAmount(day.spend);
  const impressions = parseAdsInt(day.impressions);
  const leads = extractLeadActions(day.actions);
  // CPL denominator is ALWAYS On-Meta Leads (onsite), never the aggregate
  // total: with website conversions present, spend/total would understate CPL.
  // Missing onsite stays NULL (N/A) — never falls back to the total.
  const total =
    leads.aggregate !== null
      ? leads.aggregate
      : leads.onsite !== null || leads.website !== null
        ? (leads.onsite ?? 0) + (leads.website ?? 0)
        : null;
  const onsiteCpl =
    leads.onsite !== null && leads.onsite > 0 && spend !== null ? spend / leads.onsite : null;
  return {
    account_id: accountId,
    ad_account_id: adAccountId,
    date_start: dateStart,
    level,
    object_id: objectId,
    object_name: objectName,
    spend,
    impressions,
    reach: parseAdsInt(day.reach),
    frequency: parseAdsAmount(day.frequency),
    clicks: parseAdsInt(day.clicks),
    ctr: parseAdsAmount(day.ctr),
    cpc: parseAdsAmount(day.cpc),
    cpm: parseAdsAmount(day.cpm),
    inline_link_clicks: parseAdsInt(day.inline_link_clicks),
    inline_link_click_ctr: parseAdsAmount(day.inline_link_click_ctr),
    cost_per_inline_link_click: parseAdsAmount(day.cost_per_inline_link_click),
    leads_onsite: leads.onsite,
    leads_website: leads.website,
    leads_total: total,
    cost_per_lead: onsiteCpl,
    actions: Array.isArray(day.actions) ? day.actions : [],
    cost_per_action_type: Array.isArray(day.cost_per_action_type) ? day.cost_per_action_type : [],
    attribution,
    currency,
    timezone,
    fetched_at: new Date().toISOString(),
  };
}

const DAILY_FIELDS =
  "spend,impressions,reach,frequency,cpm,clicks,ctr,cpc,inline_link_clicks,inline_link_click_ctr,cost_per_inline_link_click,actions,cost_per_action_type";

/**
 * Canonical object id for Insights calls (`act_<digits>`, no leading
 * slash — callers prepend it). Accepts digits or the canonical form and
 * throws on anything else, so a request path can never contain `act_act_`.
 */
export function adsInsightsObjectId(adAccountId: string): string {
  const canonical = normalizeManualActId(adAccountId);
  if (!canonical) throw new Error("Invalid ad account ID.");
  return canonical;
}

/**
 * Documented campaign-metadata edge for the configured Graph version
 * (`/act_<id>/campaigns`, verified live on v26.0; the legacy
 * `/adcampaigns` alias no longer exists there). Full path including the
 * leading slash — call with adsGraphRequest, never fetchInsightsPage
 * (which appends `/insights`).
 */
export function adsCampaignsEdgePath(adAccountId: string): string {
  return `/${adsInsightsObjectId(adAccountId)}/campaigns`;
}

async function fetchAllPages(
  objectPath: string,
  params: Record<string, string | number | boolean | undefined | null>,
  opts: { token: string; config: MetaAdsAnalyticsConfig },
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let after: string | undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < META_ADS_MAX_PAGES; page++) {
    const { fetchInsightsPage } = await import("./graph-client");
    const res = await fetchInsightsPage(
      objectPath,
      after ? { ...params, after } : params,
      { token: opts.token, config: opts.config, maxAttempts: 3 },
    );
    out.push(...res.rows);
    const next = res.paging?.next;
    if (!next) break;
    let nextAfter: string | undefined;
    try {
      const u = new URL(next);
      nextAfter = u.searchParams.get("after") ?? undefined;
    } catch {
      break;
    }
    // Repeated/empty cursor = API loop guard: stop instead of refetching.
    if (!nextAfter || seenCursors.has(nextAfter)) break;
    seenCursors.add(nextAfter);
    after = nextAfter;
  }
  // Dedupe identical rows (same object+date) keeping the last occurrence.
  const deduped = new Map<string, Record<string, unknown>>();
  for (const row of out) {
    const key = `${String((row as { campaign_id?: unknown }).campaign_id ?? (row as { ad_id?: unknown }).ad_id ?? "")}|${String(row.date_start ?? row.date_stop ?? "")}`;
    deduped.set(key, row);
  }
  return [...deduped.values()];
}

export interface SyncOutcome {
  ok: boolean;
  syncedDays: number;
  campaigns: number;
  rateLimited?: boolean;
  needsReauth?: boolean;
  error?: string;
}

/**
 * Bounded sync for one (account, ad account). All Meta reads happen first;
 * database writes happen only afterwards, so a partial/failed fetch can
 * never publish an incomplete snapshot. Throws nothing — returns outcome.
 */
export async function syncAdAccount(args: {
  db: SupabaseClient;
  config: MetaAdsAnalyticsConfig;
  accountId: string;
  adAccountId: string;
  token: string;
  currency: string | null;
  timezone: string;
  /** Canonical attribution key; defaults to the shared constant. */
  attribution?: string;
  /** Claim ownership token from claimDueSync. Required. */
  runId: string;
  /** Explicit inclusive range (manual refresh). Defaults to trailing backfill. */
  from?: string | null;
  to?: string | null;
  backfillDays?: number;
}): Promise<SyncOutcome> {
  const {
    db, config, accountId, adAccountId, token, currency, runId,
    attribution = META_ADS_ATTRIBUTION_KEY,
    backfillDays = META_ADS_INITIAL_BACKFILL_DAYS,
  } = args;
  const timezone = args.timezone || "UTC";
  // Explicit ranges (manual refresh, ensure missing span, chained backfill)
  // are honored exactly. Periodic runs (no explicit range) use the recent
  // mutable window once the connection has ever succeeded, else the full
  // initial window for brand-new connections. The state lookup happens
  // before any Meta call so a failed lookup simply falls back to the
  // initial window (fail open to more data, never to no sync).
  let periodicDays = backfillDays;
  if (!args.from || !args.to) {
    try {
      const { data: preState } = await db
        .from("meta_ads_sync_state")
        .select("last_success_at")
        .eq("account_id", accountId)
        .eq("ad_account_id", adAccountId)
        .maybeSingle();
      const pre = (preState ?? {}) as { last_success_at?: string | null };
      if (pre.last_success_at) periodicDays = META_ADS_RECENT_RESYNC_DAYS;
    } catch {
      periodicDays = backfillDays;
    }
  }
  const range: SyncRange =
    args.from && args.to ? { from: args.from, to: args.to } : backfillRange(periodicDays, timezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(range.from) || !/^\d{4}-\d{2}-\d{2}$/.test(range.to) || range.from > range.to) {
    return { ok: false, syncedDays: 0, campaigns: 0, error: "Invalid sync range." };
  }
  if ((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86_400_000 > META_ADS_MAX_RANGE_DAYS) {
    return { ok: false, syncedDays: 0, campaigns: 0, error: "Sync range too large." };
  }
  // Canonical bare id (`act_<digits>`, no slash): fetchInsightsPage prepends
  // `/` and appends `/insights`, so this yields exactly `/act_<id>/insights`.
  // Invalid input fails closed here — never a malformed `act_act_` request.
  let insightsObjectId: string;
  try {
    insightsObjectId = adsInsightsObjectId(adAccountId);
  } catch {
    return { ok: false, syncedDays: 0, campaigns: 0, error: "Invalid ad account ID." };
  }
  const objectPath = insightsObjectId;

  /** Re-verify ownership of the claim + an active connection before ANY publish. */
  async function assertActive(): Promise<void> {
    const { data, error } = await db
      .from("meta_ads_sync_state")
      .select("status,claimed_by")
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const st = (data ?? null) as { status?: string; claimed_by?: string | null } | null;
    if (error || !st || st.status !== "running" || st.claimed_by !== runId) {
      throw new StaleWorkerError();
    }
    const { data: conn, error: connErr } = await db
      .from("meta_ads_account_connections")
      .select("status")
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const crow = (conn ?? null) as { status?: string } | null;
    if (connErr || !crow || crow.status !== "connected") {
      throw new StaleWorkerError("Connection revoked or removed mid-sync.");
    }
  }

  async function finishFailed(message: string, rateLimited: boolean, needsReauth: boolean, attempts: number, maxAttempts: number): Promise<SyncOutcome> {
    const nextAttempts = Math.min(attempts + 1, Math.max(maxAttempts, 1));
    const backoffMin = Math.min(30 * 2 ** Math.max(nextAttempts - 1, 0), META_ADS_MAX_BACKOFF_MIN);
    // Release the claim only if we still own it — never clobber a newer worker.
    await db
      .from("meta_ads_sync_state")
      .update({
        status: "failed",
        last_error: message.slice(0, 500),
        claimed_at: null,
        claimed_by: null,
        attempts: nextAttempts,
        next_run_at: new Date(Date.now() + backoffMin * 60_000).toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId)
      .eq("claimed_by", runId);
    return { ok: false, syncedDays: 0, campaigns: 0, rateLimited, needsReauth, error: message.slice(0, 300) };
  }

  // Current attempt count (for bounded backoff) + backfill target + freshness
  // anchor (null = brand-new connection that still needs the initial window).
  const { data: stateRow } = await db
    .from("meta_ads_sync_state")
    .select("attempts,max_attempts,backfill_target,last_success_at")
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .maybeSingle();
  const st0 = (stateRow ?? {}) as { attempts?: number; max_attempts?: number; backfill_target?: string | null; last_success_at?: string | null };
  const attempts = typeof st0.attempts === "number" ? st0.attempts : 0;
  const maxAttempts = typeof st0.max_attempts === "number" && st0.max_attempts > 0 ? st0.max_attempts : 8;
  const backfillTarget = /^\d{4}-\d{2}-\d{2}$/.test(st0.backfill_target ?? "")
    ? (st0.backfill_target as string)
    : accountLocalDay(90, timezone);

  try {
    const reporting = metaAdsReportingParams();
    // Large scopes (Maximum) walk the window in bounded slices inside
    // this single claim; publishing still happens once, atomically, for
    // the whole scope below. Ownership is re-verified per slice so a
    // revoked connection mid-walk aborts before the next Meta call.
    const slices = splitRangeByDays(range.from, range.to, META_ADS_FETCH_SLICE_DAYS);
    const accountDays: Array<Record<string, unknown>> = [];
    const campaignDays: Array<Record<string, unknown>> = [];
    for (const slice of slices) {
      await assertActive();
      // Account daily grain (exact per-day reach/frequency).
      const timeRange = JSON.stringify({ since: slice.from, until: slice.to });
      accountDays.push(...await fetchAllPages(
        objectPath,
        {
          time_range: timeRange,
          time_increment: 1,
          fields: DAILY_FIELDS,
          ...reporting,
        },
        { token, config },
      ));

      // Campaign daily grain.
      campaignDays.push(...await fetchAllPages(
        objectPath,
        {
          level: "campaign",
          time_range: timeRange,
          time_increment: 1,
          fields: `campaign_id,campaign_name,${DAILY_FIELDS}`,
          limit: 100,
          ...reporting,
        },
        { token, config },
      ));
    }

    const rows: DailyRow[] = [];
    for (const day of accountDays) {
      const ds = typeof day.date_start === "string" ? day.date_start.slice(0, 10) : null;
      if (!ds || ds < range.from || ds > range.to) continue;
      const r = toDailyRow(accountId, adAccountId, "account", adAccountId, null, day, ds, currency, timezone, attribution);
      if (r) rows.push(r);
    }
    const campaignIds = new Set<string>();
    for (const day of campaignDays) {
      const ds = typeof day.date_start === "string" ? day.date_start.slice(0, 10) : null;
      const cid = typeof day.campaign_id === "string" ? day.campaign_id : null;
      if (!ds || !cid || ds < range.from || ds > range.to) continue;
      campaignIds.add(cid);
      const r = toDailyRow(
        accountId, adAccountId, "campaign", cid,
        typeof day.campaign_name === "string" ? day.campaign_name : null,
        day, ds, currency, timezone, attribution,
      );
      if (r) rows.push(r);
    }

    // ---- Publish phase: only complete, verified fetches reach the database
    // via ONE fenced, transactional RPC (claim + connection generation are
    // validated on locked rows inside the same transaction that writes).
    // A throw anywhere above skips every write below (no partial snapshots).
    // Period rows (account + per-campaign): exact period reach/frequency.
    const periodPayload: Array<Record<string, unknown>> = [];
    const periodRange = { since: range.from, until: range.to };
    const acctPeriod = await fetchAllPages(
      objectPath,
      {
        time_range: JSON.stringify(periodRange),
        fields: `spend,impressions,reach,frequency,clicks,actions,cost_per_action_type`,
        ...reporting,
      },
      { token, config },
    );
    const ap = (acctPeriod[0] ?? null) as Record<string, unknown> | null;
    if (ap) {
      const leads = extractLeadActions(ap.actions);
      const total =
        leads.aggregate !== null
          ? leads.aggregate
          : leads.onsite !== null || leads.website !== null
            ? (leads.onsite ?? 0) + (leads.website ?? 0)
            : null;
      const spend = parseAdsAmount(ap.spend);
      // Onsite CPL only (see toDailyRow): never spend/total.
      const onsiteCpl =
        leads.onsite !== null && leads.onsite > 0 && spend !== null ? spend / leads.onsite : null;
      periodPayload.push({
        level: "account",
        object_id: adAccountId,
        spend,
        impressions: parseAdsInt(ap.impressions),
        reach: parseAdsInt(ap.reach),
        frequency: parseAdsAmount(ap.frequency),
        clicks: parseAdsInt(ap.clicks),
        leads_onsite: leads.onsite,
        leads_website: leads.website,
        leads_total: total,
        cost_per_lead: onsiteCpl,
        currency,
        timezone,
      });
    }

    // Per-campaign period rows (bounded by campaigns actually observed):
    // exact period reach/frequency for the campaign table. Read-only here;
    // all writes happen in the single fenced publish below.
    const seenCampaigns = [...new Set(rows.filter((r) => r.level === "campaign").map((r) => r.object_id))].slice(0, 50);
    for (const cid of seenCampaigns) {
      try {
        // fetchAllPages appends `/insights` itself: pass the bare campaign
        // id so the request is exactly `/<campaign_id>/insights`.
        const cp = await fetchAllPages(
          cid,
          {
            time_range: JSON.stringify({ since: range.from, until: range.to }),
            fields: "spend,impressions,reach,frequency",
            ...reporting,
          },
          { token, config },
        );
        const crow = (cp[0] ?? null) as Record<string, unknown> | null;
        if (!crow) continue;
        periodPayload.push({
          level: "campaign",
          object_id: cid,
          spend: parseAdsAmount(crow.spend),
          impressions: parseAdsInt(crow.impressions),
          reach: parseAdsInt(crow.reach),
          frequency: parseAdsAmount(crow.frequency),
          clicks: null,
          leads_onsite: null,
          leads_website: null,
          leads_total: null,
          cost_per_lead: null,
          currency,
          timezone,
        });
      } catch {
        // Per-campaign period is best-effort; daily rows already cover spend/leads.
        continue;
      }
    }

    // Campaign metadata snapshot (bounded): names + status for the table.
    // Documented edge (/act_<id>/campaigns, verified live on v26.0) via a
    // plain GET — never fetchInsightsPage, which appends `/insights`.
    // Best-effort — insights rows remain the source of truth for metrics.
    // Collected here, written once inside the fenced publish (never a
    // separate unfenced write).
    let metaPayload: Array<Record<string, unknown>> = [];
    try {
      const { adsGraphRequest } = await import("./graph-client");
      const camps: Array<Record<string, unknown>> = [];
      let after: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res = await adsGraphRequest<{ data?: Array<Record<string, unknown>>; paging?: { next?: string } }>(
          adsCampaignsEdgePath(adAccountId),
          {
            params: after
              ? { fields: "id,name,status,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time", limit: 100, after }
              : { fields: "id,name,status,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time", limit: 100 },
            token, config, maxAttempts: 2,
          },
        );
        if (Array.isArray(res.data)) camps.push(...res.data);
        const next = res.paging?.next;
        if (!next) break;
        try {
          const u = new URL(next);
          after = u.searchParams.get("after") ?? undefined;
        } catch {
          break;
        }
        if (!after) break;
      }
      metaPayload = camps
        .filter((c) => typeof c.id === "string")
        .slice(0, 200)
        .map((c) => ({
          campaign_id: c.id as string,
          name: (c.name as string | undefined) ?? null,
          status: (c.status as string | undefined) ?? null,
          effective_status: (c.effective_status as string | undefined) ?? null,
          objective: (c.objective as string | undefined) ?? null,
          daily_budget: parseAdsAmount(c.daily_budget) !== null ? (parseAdsAmount(c.daily_budget) as number) / 100 : null,
          lifetime_budget: parseAdsAmount(c.lifetime_budget) !== null ? (parseAdsAmount(c.lifetime_budget) as number) / 100 : null,
          start_time: (c.start_time as string | undefined) ?? null,
          stop_time: (c.stop_time as string | undefined) ?? null,
        }));
    } catch {
      // Metadata is best-effort; insights rows are the source of truth.
    }

    // Single transactional, claim-fenced range replacement. Validates
    // (running claim ownership + live connection generation) on locked rows
    // inside the same transaction that deletes/re-inserts the scope, so a
    // disconnected, expired or replaced worker can never publish stale data.
    // Empty payloads delete the synced scope (verified empty supersedes
    // previous figures); all other ranges are untouched. Any failure rolls
    // back entirely (previous complete snapshot preserved).
    await assertActive();
    {
      const dailyPayload = rows.map((r) => ({
        date_start: r.date_start,
        level: r.level,
        object_id: r.object_id,
        object_name: r.object_name,
        spend: r.spend,
        impressions: r.impressions,
        reach: r.reach,
        frequency: r.frequency,
        clicks: r.clicks,
        ctr: r.ctr,
        cpc: r.cpc,
        cpm: r.cpm,
        inline_link_clicks: r.inline_link_clicks,
        inline_link_click_ctr: r.inline_link_click_ctr,
        cost_per_inline_link_click: r.cost_per_inline_link_click,
        leads_onsite: r.leads_onsite,
        leads_website: r.leads_website,
        leads_total: r.leads_total,
        cost_per_lead: r.cost_per_lead,
        actions: r.actions,
        cost_per_action_type: r.cost_per_action_type,
        currency: r.currency,
        timezone: r.timezone,
      }));
      const { error: publishError } = await db.rpc("publish_meta_ads_cache", {
        p_account_id: accountId,
        p_ad_account_id: adAccountId,
        p_run_id: runId,
        p_from: range.from,
        p_to: range.to,
        p_daily: dailyPayload,
        p_period: periodPayload,
        p_campaigns: metaPayload,
      });
      if (publishError) {
        const msg = publishError.message ?? "Publish rejected.";
        if (/stale worker|connection changed/i.test(msg)) throw new StaleWorkerError(msg);
        throw publishError;
      }

      // Record per-day coverage in the same fenced manner (claim +
      // connection generation re-validated inside the transaction), so a
      // successfully synchronized EMPTY range counts as complete and a
      // disconnected/expired/replaced worker can never mark coverage.
      // Any failure here aborts before the success update below, leaving
      // the published snapshot intact but uncovered — the next sync
      // simply re-covers the range (fail closed, never false-complete).
      {
        const { error: coverageError } = await db.rpc("note_meta_ads_coverage", {
          p_account_id: accountId,
          p_ad_account_id: adAccountId,
          p_run_id: runId,
          p_from: range.from,
          p_to: range.to,
        });
        if (coverageError) {
          const msg = coverageError.message ?? "Coverage rejected.";
          if (/stale worker|connection changed/i.test(msg)) throw new StaleWorkerError(msg);
          throw coverageError;
        }
      }
    }

    // Automatic historical backfill: after every successful sync, check the
    // coverage ledger for the [backfill_target, today] window and, when a
    // gap remains, queue exactly that span as the next one-shot job (picked
    // up by the regular worker — no special scheduler, no full re-sync).
    // Current-day priority: when the remaining gap is large AND reaches
    // today, the next run is the small recent window (NULL span → the
    // periodic trailing days including today) instead of one giant
    // historical fetch. The backfill_target persists, so older gaps resume
    // on the run after — large backfills can never starve today's data,
    // and Maximum ranges still complete via successive chaining.
    let nextFrom: string | null = null;
    let nextTo: string | null = null;
    let todayPriority = false;
    try {
      const todayKey = accountLocalDay(0, timezone);
      if (backfillTarget <= todayKey) {
        const { data: covData, error: covError } = await db.rpc("get_meta_ads_coverage", {
          p_ad_account_id: adAccountId,
          p_from: backfillTarget < range.from ? backfillTarget : range.from,
          p_to: todayKey,
          p_account_id: accountId,
        });
        const cov = (Array.isArray(covData) ? covData[0] : null) as {
          covered?: boolean | null; missing_from?: string | null; missing_to?: string | null;
        } | null;
        if (!covError && cov && cov.covered === false && cov.missing_from && cov.missing_to) {
          const gapDays = Math.round(
            (Date.parse(`${cov.missing_to}T00:00:00Z`) - Date.parse(`${cov.missing_from}T00:00:00Z`)) / 86_400_000,
          );
          const reachesToday = cov.missing_to >= todayKey;
          const justSyncedHistorical = range.to < todayKey;
          // Large gap reaching today after a historical run: do today
          // first (NULL span = recent window), backfill resumes next tick.
          if (reachesToday && justSyncedHistorical && Number.isFinite(gapDays) && gapDays > META_ADS_RECENT_RESYNC_DAYS * 2) {
            nextFrom = null;
            nextTo = null;
            todayPriority = true;
          } else {
            nextFrom = cov.missing_from;
            nextTo = cov.missing_to;
          }
        }
      }
    } catch {
      // Coverage chaining is best-effort: the current sync already
      // succeeded and is fully recorded; backfill resumes next time.
    }

    // Success releases the claim only if we still own it, records the exact
    // coverage window, and schedules the next run: an immediate re-run for
    // a chained backfill span or a prioritized today refresh (large-gap
    // split above), otherwise the regular hourly cadence.
    // An empty but complete response is a genuine zero-activity report for
    // this range — and because freshness is timestamp-based (not coverage
    // permanent), that zero never blocks a future re-sync of today. The
    // one-shot manual range is consumed so later runs revert to the recent
    // window unless chaining queued the next span above.
    const nowIso = new Date().toISOString();
    await db
      .from("meta_ads_sync_state")
      .update({
        status: "succeeded",
        last_success_at: nowIso,
        last_error: null,
        claimed_at: null,
        claimed_by: null,
        attempts: 0,
        sync_from: nextFrom,
        sync_to: nextTo,
        backfill_target: backfillTarget,
        last_covered_from: range.from,
        last_covered_to: range.to,
        next_run_at: (nextFrom || todayPriority)
          ? nowIso
          : new Date(Date.now() + syncIntervalMinutes() * 60_000).toISOString(),
        updated_at: nowIso,
      })
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId)
      .eq("claimed_by", runId);

    // A successful Meta round-trip proves the token again: clear any
    // stale needs_reauth flag (revoked rows never reach here).
    await db
      .from("meta_ads_account_connections")
      .update({ status: "connected", last_error: null, updated_at: nowIso })
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId)
      .neq("status", "revoked");

    return { ok: true, syncedDays: rows.length, campaigns: campaignIds.size };
  } catch (err) {
    if (err instanceof StaleWorkerError) {
      // Another worker owns the job now, or the connection was revoked:
      // do not touch state, do not publish, just stop.
      return { ok: false, syncedDays: 0, campaigns: 0, error: err.message.slice(0, 300) };
    }
    const message = err instanceof Error ? err.message : String(err);
    const auth = err instanceof MetaAdsGraphError && err.code === "auth_error";
    const limited = err instanceof MetaAdsGraphError && err.code === "rate_limited";
    if (auth) {
      await markAdsNeedsReauth(db, accountId, adAccountId, message).catch(() => {});
    }
    return finishFailed(message, limited, auth, attempts, maxAttempts);
  }
}

/** Claim one due sync via the atomic database claim (duplicate-job
 *  protection). The run token is minted inside the claiming transaction;
 *  completion/failure/publication updates are conditional on it, so an
 *  expired worker can never overwrite a newer worker's state. */
export async function claimDueSync(
  db: SupabaseClient,
  claimedBy: string,
): Promise<{ accountId: string; adAccountId: string; runId: string; from: string | null; to: string | null } | null> {
  const { data, error } = await db.rpc("claim_meta_ads_sync", {
    p_claimed_by: claimedBy,
  });
  if (error) return null;
  const row = (Array.isArray(data) ? data[0] : null) as {
    o_account_id?: string; o_ad_account_id?: string; o_run_id?: string;
    o_from?: string | null; o_to?: string | null;
  } | null;
  if (!row || !row.o_account_id || !row.o_ad_account_id || !row.o_run_id) return null;
  return {
    accountId: row.o_account_id,
    adAccountId: row.o_ad_account_id,
    runId: row.o_run_id,
    from: row.o_from ?? null,
    to: row.o_to ?? null,
  };
}

export async function runDueSyncs(args: {
  db: SupabaseClient;
  config: MetaAdsAnalyticsConfig;
  claimedBy: string;
  limit?: number;
}): Promise<Array<{ accountId: string; adAccountId: string; ok: boolean }>> {
  const out: Array<{ accountId: string; adAccountId: string; ok: boolean }> = [];
  const limit = Math.min(Math.max(args.limit ?? syncWorkerLimit(), 1), 5);
  for (let i = 0; i < limit; i++) {
    const claim = await claimDueSync(args.db, args.claimedBy);
    if (!claim) break;
    const tokenRow = await getAdsConnectionToken(args.db, claim.accountId, claim.adAccountId);
    if (!tokenRow) {
      out.push({ ...claim, ok: false });
      continue;
    }
    const conn = await args.db
      .from("meta_ads_account_connections")
      .select("currency,timezone")
      .eq("account_id", claim.accountId)
      .eq("ad_account_id", claim.adAccountId)
      .maybeSingle();
    const meta = (conn.data ?? {}) as { currency?: string | null; timezone?: string | null };
    const outcome = await syncAdAccount({
      db: args.db,
      config: args.config,
      accountId: claim.accountId,
      adAccountId: claim.adAccountId,
      token: tokenRow.token,
      currency: meta.currency ?? null,
      timezone: meta.timezone ?? "UTC",
      runId: claim.runId,
      from: claim.from,
      to: claim.to,
    });
    out.push({ ...claim, ok: outcome.ok });
  }
  return out;
}
