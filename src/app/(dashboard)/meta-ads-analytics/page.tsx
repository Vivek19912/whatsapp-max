"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { loadAdsBalance } from "@/lib/meta-ads-analytics/balance";
import { formatChartDay } from "@/lib/meta-ads-analytics/chart-format";
import { META_ADS_LIVE_INTERVAL_MS } from "@/lib/meta-ads-analytics/freshness";
import { assignFlowColors, OTHERS_COLOR } from "@/lib/dashboard/flow-colors";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/dashboard/empty-state";
import { DashboardTabs } from "@/components/dashboard/dashboard-tabs";
import { SkeletonCard } from "@/components/dashboard/skeleton";
import { DailyBarCard, PrimaryStat, fmtInt, fmtMoney } from "@/components/meta-ads-analytics/ads-dashboard-cards";
import {
  buildStackedDaily,
  formatDisplayDate,
  formatLastSynced,
  loadAdsAccounts,
  loadAdsCampaigns,
  loadAdsDaily,
  loadAdsOverview,
  loadAdsSyncStatus,
  pickTopCampaigns,
  postAdsRefresh,
  postLiveToday,
  requestAdsCoverage,
  resolveAdsRange,
  resolveSelectedAccount,
  withTimeout,
  type AdsAccount,
  type AdsCampaignRow,
  type AdsDatePreset,
  type AdsDay,
  type AdsOverview,
  type CampaignVisibility,
} from "@/lib/meta-ads-analytics/client";

const PRESETS: Array<{ value: AdsDatePreset; label: string }> = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "last7", label: "Last 7 Days" },
  { value: "last14", label: "Last 14 Days" },
  { value: "last30", label: "Last 30 Days" },
  { value: "thisMonth", label: "This Month" },
  { value: "lastMonth", label: "Last Month" },
  { value: "maximum", label: "Maximum" },
  { value: "custom", label: "Custom Date Range" },
];

function StatusBadge({ status }: { status: string | null }) {
  const s = (status ?? "unknown").toUpperCase().replace(/_/g, " ");
  const active = s === "ACTIVE";
  const paused = s === "PAUSED";
  return (
    <Badge variant="outline" className={active ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400" : paused ? "border-amber-500/40 text-amber-600 dark:text-amber-400" : ""}>
      {s.charAt(0) + s.slice(1).toLowerCase()}
    </Badge>
  );
}

export default function MetaAdsAnalyticsPage() {
  const { accountRole, profileLoading } = useAuth();
  const isOwner = !profileLoading && accountRole === "owner";
  const isDenied = !profileLoading && accountRole !== "owner";

  const [accounts, setAccounts] = useState<AdsAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [adAccount, setAdAccount] = useState<string>("");
  const [preset, setPreset] = useState<AdsDatePreset>("last7");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [overview, setOverview] = useState<AdsOverview | null>(null);
  const [days, setDays] = useState<AdsDay[]>([]);
  const [campaigns, setCampaigns] = useState<AdsCampaignRow[]>([]);
  const [campaignTotal, setCampaignTotal] = useState(0);
  const [campaignPage, setCampaignPage] = useState(1);
  const [campaignPageSize, setCampaignPageSize] = useState(25);
  const [campaignSort, setCampaignSort] = useState("spend");
  const [campaignDir, setCampaignDir] = useState("desc");
  const [campaignVisibility, setCampaignVisibility] = useState<CampaignVisibility>("all");
  const [campaignSearch, setCampaignSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Single status line for manual refresh / auto revalidation. Rendered
  // EXCLUSIVELY with the queued/syncing indicators below (never both at
  // once): it is set to a success/failure message only after the worker is
  // no longer pending/running for the tracked request.
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const [syncInfo, setSyncInfo] = useState<{
    last_synced_at?: string | null;
    scope_synced_at?: string | null;
    status?: string;
    pending?: boolean;
    covered?: boolean | null;
    fresh?: boolean | null;
    stale_reason?: string | null;
    last_covered_from?: string | null;
    last_covered_to?: string | null;
    refresh_request_id?: string | null;
    refresh_requested_at?: string | null;
  } | null>(null);
  // Tracks the in-flight manual refresh so ONLY a fetch newer than the
  // request can satisfy it (an old coverage record or an unrelated sync
  // never counts as fresh).
  const refreshRequestRef = useRef<{ id: string | null; atMs: number | null }>({
    id: null,
    atMs: null,
  });
  // Live Today loop guards: generation invalidates stale polls when the
  // preset/ad account changes or the page unmounts; in-flight blocks
  // overlapping ticks from this tab (server claim dedupes across tabs).
  const liveGenRef = useRef(0);
  const liveInFlightRef = useRef(false);
  // Live Available Funds (independent of the analytics date range and of
  // the analytics Last Synced timestamp): last VERIFIED amount is kept on
  // any fetch failure and flagged stale; never a fabricated zero.
  const [fundsVerified, setFundsVerified] = useState<{ amount: number; currency: string; fetchedAt: string } | null>(null);
  const [fundsStale, setFundsStale] = useState(false);
  const fundsVerifiedRef = useRef<typeof fundsVerified>(null);
  const fundsGenRef = useRef(0);
  const fundsInFlightRef = useRef(false);
  // Stacked-chart breakdown (per-campaign daily series). Raw series stay
  // in a ref so a later coverage confirmation can rebuild the rows
  // without refetching; rendered stacks live in state.
  interface BreakdownRaw {
    key: string;
    spendSegs: Array<{ id: string; name: string | null }>;
    leadsSegs: Array<{ id: string; name: string | null }>;
    totalCampaigns: number;
    perCampaign: Record<string, AdsDay[]>;
  }
  interface ChartStack {
    rows: Array<{ date: string; total: number | null; values: Record<string, number | null>; other: number | null }>;
    segments: Array<{ id: string; name: string | null }>;
    hasOther: boolean;
  }
  const [spendStack, setSpendStack] = useState<ChartStack | null>(null);
  const [leadsStack, setLeadsStack] = useState<ChartStack | null>(null);
  const [stackColors, setStackColors] = useState<Map<string, string>>(new Map());
  const breakdownRef = useRef<BreakdownRaw | null>(null);

  const activeAccount = accounts.find((a) => a.ad_account_id === adAccount) ?? null;
  const accountTz = activeAccount?.timezone || "Asia/Kolkata";

  const range = useMemo(
    () => resolveAdsRange(preset, accountTz, customFrom || undefined, customTo || undefined),
    [preset, accountTz, customFrom, customTo],
  );

  useEffect(() => {
    if (!isOwner) return;
    let cancelled = false;
    setAccountsLoading(true);
    setAccountsError(null);
    loadAdsAccounts()
      .then((d) => {
        if (cancelled) return;
        setAccounts(d.accounts);
        // Analytics follows the owner's Settings → Meta choice. Fall
        // back to the single/first connected account for legacy rows
        // that predate the persisted selection.
        const sel = resolveSelectedAccount(d.accounts);
        if (sel) setAdAccount(sel.ad_account_id);
      })
      .catch((err) => {
        if (!cancelled) setAccountsError(err instanceof Error ? err.message : "Could not load ad accounts.");
      })
      .finally(() => {
        if (!cancelled) setAccountsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOwner]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(campaignSearch.trim()), 400);
    return () => clearTimeout(t);
  }, [campaignSearch]);

  useEffect(() => {
    setCampaignPage(1);
  }, [debouncedSearch, campaignSort, campaignDir, campaignVisibility, campaignPageSize, adAccount, range.from, range.to]);

  // Complete snapshots keyed by exact coverage scope. Shown with their
  // freshness timestamp while a background revalidation runs; never mixed
  // across scopes (switching scope always starts from skeletons).
  const completeRef = useRef(new Map<string, { overview: AdsOverview | null; days: AdsDay[]; campaigns: AdsCampaignRow[]; campaignTotal: number }>());
  const loadGenRef = useRef(0);
  const autoInFlightRef = useRef<string | null>(null);
  const [autoState, setAutoState] = useState<"idle" | "loading" | "error">("idle");

  // Stacked-chart breakdown: top campaigns by range metric (from the
  // cached aggregates — no Meta calls), then one cached daily-grain
  // fetch per shown campaign. Breakdown failure never fails the
  // dashboard: charts fall back to plain account-total bars.
  async function fetchBreakdownRaw(from: string, to: string): Promise<BreakdownRaw> {
    const [spendList, leadsList] = await withTimeout(Promise.all([
      loadAdsCampaigns({ ad_account: adAccount, from, to, sort: "spend", dir: "desc", page: 1, page_size: 100, visibility: "all" }),
      loadAdsCampaigns({ ad_account: adAccount, from, to, sort: "leads_onsite", dir: "desc", page: 1, page_size: 100, visibility: "all" }),
    ]), 45000, "Top campaigns");
    const spendSegs = pickTopCampaigns(spendList.campaigns, "spend", 7);
    const leadsSegs = pickTopCampaigns(leadsList.campaigns, "leads_onsite", 7);
    const totalCampaigns = Number(spendList.total ?? 0) || 0;
    const union = [...new Set([...spendSegs, ...leadsSegs].map((s) => s.id))];
    const perCampaign: Record<string, AdsDay[]> = {};
    if (union.length > 0) {
      const settled = await withTimeout(
        Promise.allSettled(union.map((id) => loadAdsDaily({ ad_account: adAccount, from, to, campaign: id }))),
        45000,
        "Campaign daily",
      );
      settled.forEach((r, i) => {
        perCampaign[union[i]] = r.status === "fulfilled" ? r.value.days : [];
      });
    }
    return { key: "", spendSegs, leadsSegs, totalCampaigns, perCampaign };
  }

  function buildStacks(raw: BreakdownRaw, from: string, to: string, covered: boolean, accountDays: AdsDay[]) {
    const mk = (segs: Array<{ id: string; name: string | null }>, metric: "spend" | "leads_onsite") =>
      buildStackedDaily({
        from, to, accountDays, perCampaign: raw.perCampaign,
        campaignIds: segs.map((s) => s.id), metric, formatDay: formatChartDay,
        covered, hasOther: raw.totalCampaigns > segs.length,
        roundCents: metric === "spend",
      });
    setSpendStack({ rows: mk(raw.spendSegs, "spend"), segments: raw.spendSegs, hasOther: raw.totalCampaigns > raw.spendSegs.length });
    setLeadsStack({ rows: mk(raw.leadsSegs, "leads_onsite"), segments: raw.leadsSegs, hasOther: raw.totalCampaigns > raw.leadsSegs.length });
    setStackColors(assignFlowColors([...new Set([...raw.spendSegs, ...raw.leadsSegs].map((s) => s.id))]));
  }

  const load = useCallback(async () => {
    if (!isOwner || !adAccount) return;
    const gen = ++loadGenRef.current;
    // Combined performance across all campaigns — no per-campaign
    // scoping anywhere on this dashboard.
    const key = `${adAccount}|${range.from}|${range.to}|all`;
    // A new reporting scope never inherits another scope's figures:
    // clear first so skeletons (never stale numbers) paint immediately.
    // Same-scope background reloads below keep data visible instead.
    setLoading(true);
    setError(null);
    setOverview(null);
    setDays([]);
    setSpendStack(null);
    setLeadsStack(null);
    setCampaigns([]);
    setCampaignTotal(0);
    setAutoState("idle");
    try {
      // Bounded first paint: a stalled API must surface the error panel
      // with Retry, never hang on skeletons.
      const [ov, dy, cp, sy] = await withTimeout(Promise.all([
        loadAdsOverview({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsDaily({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsCampaigns({
          ad_account: adAccount, from: range.from, to: range.to,
          search: debouncedSearch || null, sort: campaignSort, dir: campaignDir,
          page: campaignPage, page_size: campaignPageSize, visibility: campaignVisibility,
        }),
        loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: "account",
        }).catch(() => ({ account: null, sync: null })),
      ]), 45000, "Dashboard data");
      if (gen !== loadGenRef.current) return;
      const sync = (sy.sync ?? null) as {
        last_success_at?: string | null;
        scope_synced_at?: string | null;
        status?: string;
        pending?: boolean;
        covered?: boolean | null;
        fresh?: boolean | null;
        stale_reason?: string | null;
        last_covered_from?: string | null;
        last_covered_to?: string | null;
        refresh_request_id?: string | null;
        refresh_requested_at?: string | null;
      } | null;
      const acct = (sy.account ?? null) as { last_synced_at?: string | null } | null;
      // "Last synced" reflects the DISPLAYED scope (newest successful fetch
      // for this exact range), never an unrelated job's timestamp.
      const displayedSyncedAt =
        (sync?.scope_synced_at as string | undefined)
        ?? (sync?.last_success_at as string | undefined)
        ?? acct?.last_synced_at ?? null;
      const syncState = {
        last_synced_at: displayedSyncedAt,
        scope_synced_at: (sync?.scope_synced_at as string | undefined) ?? null,
        status: typeof sync?.status === "string" ? (sync.status as string) : undefined,
        pending: !!sync?.pending,
        covered: (sync?.covered as boolean | null | undefined) ?? null,
        fresh: (sync?.fresh as boolean | null | undefined) ?? null,
        stale_reason: (sync?.stale_reason as string | undefined) ?? null,
        last_covered_from: (sync?.last_covered_from as string | undefined) ?? null,
        last_covered_to: (sync?.last_covered_to as string | undefined) ?? null,
        refresh_request_id: (sync?.refresh_request_id as string | undefined) ?? null,
        refresh_requested_at: (sync?.refresh_requested_at as string | undefined) ?? null,
      };
      setSyncInfo(syncState);

      // Stacked breakdown for this exact scope (cached reads only).
      // Degrades to plain totals when the breakdown is unavailable —
      // never an error panel on the charts' behalf.
      try {
        const raw = await fetchBreakdownRaw(range.from, range.to);
        if (gen !== loadGenRef.current) return;
        raw.key = key;
        breakdownRef.current = raw;
        buildStacks(raw, range.from, range.to, syncState.covered === true, dy.days);
      } catch (err) {
        if (gen !== loadGenRef.current) return;
        console.error("[ads] stacked breakdown unavailable, using totals:", err);
        breakdownRef.current = null;
        const fallback: BreakdownRaw = { key, spendSegs: [], leadsSegs: [], totalCampaigns: 0, perCampaign: {} };
        buildStacks(fallback, range.from, range.to, syncState.covered === true, dy.days);
      }

      if (syncState.covered) {
        // Complete cache for this exact scope: render with its timestamp —
        // even when stale. A stale today still renders (never skeletons for
        // covered data) while a background revalidation refreshes it below.
        const nextTotal = Number(cp.total ?? 0) || 0;
        const nextPages = Math.max(1, Math.ceil(nextTotal / campaignPageSize));
        if (cp.campaigns.length === 0 && nextTotal > 0 && campaignPage > nextPages) {
          setCampaignPage(nextPages);
          return;
        }
        const snapshot = { overview: ov.overview, days: dy.days, campaigns: cp.campaigns, campaignTotal: nextTotal };
        completeRef.current.set(key, snapshot);
        setOverview(snapshot.overview);
        setDays(snapshot.days);
        setCampaigns(snapshot.campaigns);
        setCampaignTotal(snapshot.campaignTotal);
        setLoading(false);
        // Covered-but-stale (today / recent attribution window): revalidate
        // in the background without clearing the rendered figures.
        if (syncState.fresh === false && autoInFlightRef.current !== key) {
          autoInFlightRef.current = key;
          setAutoState("loading");
          try {
            const ok = await ensureAndPoll(gen, range.from, range.to);
            if (gen !== loadGenRef.current) return;
            if (ok) {
              await reloadCovered(key);
            } else {
              setAutoState("error");
            }
          } finally {
            if (autoInFlightRef.current === key) autoInFlightRef.current = null;
          }
        }
        return;
      }

      // Incomplete scope: never render partial sums as period totals.
      // Reuse a previously completed snapshot for THIS scope if one exists
      // (with its timestamp); otherwise show skeletons while the worker
      // backfills exactly the missing span.
      const previous = completeRef.current.get(key);
      if (previous) {
        setOverview(previous.overview);
        setDays(previous.days);
        setCampaigns(previous.campaigns);
        setCampaignTotal(previous.campaignTotal);
        setLoading(false);
      }
      if (autoInFlightRef.current !== key) {
        autoInFlightRef.current = key;
        setAutoState("loading");
        try {
          const ok = await ensureAndPoll(gen, range.from, range.to);
          if (gen !== loadGenRef.current) return;
          if (ok) {
            await reloadCovered(key);
          } else {
            setAutoState("error");
            setLoading(false);
          }
        } finally {
          if (autoInFlightRef.current === key) autoInFlightRef.current = null;
        }
      } else {
        setLoading(false);
      }
    } catch (err) {
      if (gen !== loadGenRef.current) return;
      setError(err instanceof Error ? err.message : "Could not load advertising data.");
      setOverview(null);
      setDays([]);
      setCampaigns([]);
      setCampaignTotal(0);
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, adAccount, range.from, range.to, debouncedSearch, campaignSort, campaignDir, campaignPage, campaignPageSize, campaignVisibility]);

  // Reload after the worker completes the missing/stale span: re-read
  // everything and render only when the scope reports complete AND fresh
  // (fresh falls back to covered when the server predates the freshness
  // field). Preserves the previously rendered figures on failure.
  async function reloadCovered(key: string) {
    try {
      const [ov, dy, cp, sy] = await withTimeout(Promise.all([
        loadAdsOverview({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsDaily({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsCampaigns({
          ad_account: adAccount, from: range.from, to: range.to,
          search: debouncedSearch || null, sort: campaignSort, dir: campaignDir,
          page: campaignPage, page_size: campaignPageSize, visibility: campaignVisibility,
        }),
        loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: "account",
        }).catch(() => ({ account: null, sync: null })),
      ]), 45000, "Dashboard data");
      const s = (sy.sync ?? null) as { covered?: boolean | null; fresh?: boolean | null; status?: string; pending?: boolean; last_success_at?: string | null; scope_synced_at?: string | null } | null;
      const covered = !!s?.covered;
      // Freshness-gated: covered-but-stale is not done yet (worker still
      // owes a newer fetch). Null fresh (older server) falls back to covered.
      const isFresh = s?.fresh ?? covered;
      if (!covered || !isFresh) {
        setAutoState("error");
        setLoading(false);
        return;
      }
      const nextTotal = Number(cp.total ?? 0) || 0;
      const snapshot = { overview: ov.overview, days: dy.days, campaigns: cp.campaigns, campaignTotal: nextTotal };
      completeRef.current.set(key, snapshot);
      setOverview(snapshot.overview);
      setDays(snapshot.days);
      setCampaigns(snapshot.campaigns);
      setCampaignTotal(snapshot.campaignTotal);
      // Scope is now covered: rebuild the stacks from the already
      // fetched breakdown (no refetch) so gaps become verified zeros.
      const raw = breakdownRef.current;
      if (raw && raw.key === key) {
        buildStacks(raw, range.from, range.to, true, dy.days);
      }
      const sync = (sy.sync ?? null) as { last_success_at?: string | null; scope_synced_at?: string | null; status?: string; pending?: boolean; covered?: boolean | null; fresh?: boolean | null } | null;
      const displayedSyncedAt =
        (sync?.scope_synced_at as string | undefined)
        ?? (sync?.last_success_at as string | undefined)
        ?? null;
      setSyncInfo((prev) => ({
        ...(prev ?? {}),
        last_synced_at: displayedSyncedAt ?? prev?.last_synced_at ?? null,
        scope_synced_at: (sync?.scope_synced_at as string | undefined) ?? prev?.scope_synced_at ?? null,
        status: typeof sync?.status === "string" ? sync.status : prev?.status,
        pending: !!sync?.pending,
        covered: (sync?.covered as boolean | null | undefined) ?? null,
        fresh: (sync?.fresh as boolean | null | undefined) ?? null,
      }));
      setAutoState("idle");
      // Exclusive with the queued/syncing indicators (rendered only when
      // neither pending nor running — see the header below).
      setRefreshMsg("Updated successfully.");
      setLoading(false);
    } catch {
      setAutoState("error");
      setLoading(false);
    }
  }

  // Ask the server to queue exactly the missing/stale span, then poll until
  // the scope reports complete AND fresh. Bounded (~5 minutes). Returns
  // true only when freshness is confirmed — never on stale coverage.
  async function ensureAndPoll(genAtStart: number, from: string, to: string): Promise<boolean> {
    // Consecutive stalled status polls before giving up (bounded, not infinite).
    let misses = 0;
    try {
      await requestAdsCoverage(adAccount, from, to);
    } catch {
      return false;
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10000));
      if (genAtStart !== loadGenRef.current) return false;
      try {
        // Bounded per poll: a stalled status request counts as a miss,
        // never a hang. Repeated misses surface the error panel.
        const sy = await withTimeout(loadAdsSyncStatus(adAccount, {
          from, to,
          level: "account",
        }), 15000, "Sync status");
        const s = (sy.sync ?? null) as { status?: string; pending?: boolean; covered?: boolean | null; fresh?: boolean | null; last_success_at?: string | null } | null;
        const isFresh = s?.fresh ?? s?.covered ?? false;
        if (s?.covered && isFresh) return true;
        if (s?.status === "failed" && !s.pending) {
          // Worker gave up on this scope: surface failure, not silence.
          setSyncInfo((prev) => ({ ...(prev ?? {}), status: s.status, pending: false }));
          return false;
        }
        misses = 0;
      } catch {
        misses += 1;
        if (misses >= 5) return false;
      }
    }
    return false;
  }

  useEffect(() => {
    void load();
  }, [load]);

  const currency = (overview?.currency as string | undefined) ?? activeAccount?.currency ?? "USD";

  async function handleRefresh() {
    if (!adAccount || refreshing) return;
    setRefreshing(true);
    setRefreshMsg(null);
    // Available Funds refetches immediately too (server dedupes subject
    // to its in-flight guard); analytics queue behavior is unchanged.
    void loadFunds();
    try {
      const res = await postAdsRefresh(adAccount, range.from, range.to);
      if (res.pending) {
        // A job is already active: watch it — never overwrite its scope.
        // Preserve the tracked request when the server returns one.
        if (res.request_id && res.requested_at) {
          refreshRequestRef.current = {
            id: res.request_id,
            atMs: Date.parse(res.requested_at),
          };
        }
        setRefreshMsg("Sync in progress — watching for fresh data…");
        void pollForFresh();
      } else if (res.cooldown) {
        setRefreshMsg(typeof res.message === "string" ? res.message : "Recently synchronized. Please wait a few minutes.");
      } else {
        // Track THIS request: only a fetch newer than requested_at counts.
        if (res.request_id && res.requested_at) {
          const atMs = Date.parse(res.requested_at);
          refreshRequestRef.current = {
            id: res.request_id,
            atMs: Number.isFinite(atMs) ? atMs : Date.now(),
          };
        } else {
          refreshRequestRef.current = { id: null, atMs: Date.now() };
        }
        setRefreshMsg("Refresh queued — waiting for the worker…");
        void pollForFresh();
      }
    } catch (err) {
      // Preserve the last valid figures: a failed queue never clears data.
      setRefreshMsg(err instanceof Error ? err.message : "Refresh failed.");
    } finally {
      setRefreshing(false);
    }
  }

  // After a manual refresh, poll until a fetch NEWER than the tracked
  // request lands for this exact scope, then reload all metrics (KPIs,
  // charts, campaign table). Cached data stays visible meanwhile; a failed
  // or timed-out refresh preserves it and reports failure — never clears
  // figures and never declares success on stale coverage. Bounded: ~5 min.
  async function pollForFresh() {
    const startedAt = Date.now();
    const trackedId = refreshRequestRef.current.id;
    const trackedAt = refreshRequestRef.current.atMs ?? startedAt;
    let misses = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10000));
      let sy: Awaited<ReturnType<typeof loadAdsSyncStatus>> | null = null;
      try {
        sy = await withTimeout(loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: "account",
        }), 15000, "Sync status");
        misses = 0;
        const s = (sy.sync ?? null) as {
          last_success_at?: string | null; scope_synced_at?: string | null; scope_fetched_at?: string | null;
          status?: string; pending?: boolean; covered?: boolean | null; fresh?: boolean | null;
          refresh_request_id?: string | null; refresh_requested_at?: string | null;
        } | null;
        // Displayed-scope timestamp: the newest fetch for THIS range.
        const displayedAt =
          (s?.scope_fetched_at as string | undefined)
          ?? (s?.scope_synced_at as string | undefined)
          ?? (s?.last_success_at as string | undefined) ?? null;
        const sync = {
          last_synced_at: displayedAt,
          scope_synced_at: ((s?.scope_synced_at ?? s?.scope_fetched_at) as string | undefined) ?? null,
          status: typeof s?.status === "string" ? (s.status as string) : undefined,
          pending: !!s?.pending,
          covered: (s?.covered as boolean | null | undefined) ?? null,
          fresh: (s?.fresh as boolean | null | undefined) ?? null,
          refresh_request_id: (s?.refresh_request_id as string | undefined) ?? null,
          refresh_requested_at: (s?.refresh_requested_at as string | undefined) ?? null,
        };
        setSyncInfo((prev) => ({ ...(prev ?? {}), ...sync }));
        const isRunning = s?.status === "running";
        // Success ONLY when a fetch newer than the tracked request lands
        // for this scope (fresh + scope timestamp past the request). Old
        // coverage or an unrelated sync can never satisfy a new refresh.
        const fetchedMs = displayedAt ? Date.parse(displayedAt) : NaN;
        const requestSatisfied =
          Number.isFinite(fetchedMs) && fetchedMs > trackedAt
          && (trackedId == null || sync.refresh_request_id == null || sync.refresh_request_id === trackedId);
        const freshSatisfied = (sync.fresh ?? sync.covered) === true && requestSatisfied;
        if (freshSatisfied && !sync.pending && !isRunning) {
          setRefreshMsg("Updated successfully.");
          // Today: silent in-place swap (no skeleton flicker). Other
          // ranges keep the existing full reload behavior untouched.
          if (preset === "today") {
            await silentReloadToday(liveGenRef.current);
          } else {
            await load();
          }
          return;
        }
        if (Date.now() - startedAt > 120000 && (sync.pending || isRunning)) {
          setRefreshMsg(sync.pending ? "Refresh queued — waiting for the worker…" : "Syncing…");
        }
        if (s?.status === "failed" && !sync.pending) {
          // Preserve the last valid figures: report failure, keep data.
          setRefreshMsg("Sync failed — showing last valid data. Please try again.");
          return;
        }
      } catch {
        misses += 1;
        if (misses >= 5) {
          setRefreshMsg("Status checks are timing out — showing last valid data. Please try again.");
          return;
        }
        continue;
      }
    }
    // Timeout: the worker has not published fresh data yet. Preserve the
    // cached figures and say so — never claim freshness, never clear data.
    setRefreshMsg("Sync is still queued behind the worker — showing last valid data.");
  }

  // Silent Today reload: re-read KPIs, charts (fresh per-campaign
  // breakdown), campaign table and sync info WITHOUT clearing rendered
  // figures or flashing skeletons. Any failure preserves current data.
  async function silentReloadToday(genAtStart: number): Promise<boolean> {
    try {
      const [ov, dy, cp, sy] = await withTimeout(Promise.all([
        loadAdsOverview({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsDaily({ ad_account: adAccount, from: range.from, to: range.to, campaign: null }),
        loadAdsCampaigns({
          ad_account: adAccount, from: range.from, to: range.to,
          search: debouncedSearch || null, sort: campaignSort, dir: campaignDir,
          page: campaignPage, page_size: campaignPageSize, visibility: campaignVisibility,
        }),
        loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: "account",
        }).catch(() => ({ account: null, sync: null })),
      ]), 45000, "Dashboard data");
      if (genAtStart !== liveGenRef.current) return false;
      const s = (sy.sync ?? null) as {
        last_success_at?: string | null; scope_synced_at?: string | null; scope_fetched_at?: string | null;
        status?: string; pending?: boolean; covered?: boolean | null; fresh?: boolean | null;
        refresh_request_id?: string | null; refresh_requested_at?: string | null;
        last_covered_from?: string | null; last_covered_to?: string | null;
      } | null;
      const displayedAt =
        (s?.scope_fetched_at as string | undefined)
        ?? (s?.scope_synced_at as string | undefined)
        ?? (s?.last_success_at as string | undefined) ?? null;
      setSyncInfo((prev) => ({
        ...(prev ?? {}),
        last_synced_at: displayedAt ?? prev?.last_synced_at ?? null,
        scope_synced_at: ((s?.scope_synced_at ?? s?.scope_fetched_at) as string | undefined) ?? prev?.scope_synced_at ?? null,
        status: typeof s?.status === "string" ? s.status : prev?.status,
        pending: !!s?.pending,
        covered: (s?.covered as boolean | null | undefined) ?? null,
        fresh: (s?.fresh as boolean | null | undefined) ?? null,
        refresh_request_id: (s?.refresh_request_id as string | undefined) ?? null,
        refresh_requested_at: (s?.refresh_requested_at as string | undefined) ?? null,
      }));
      const key = `${adAccount}|${range.from}|${range.to}|all`;
      const nextTotal = Number(cp.total ?? 0) || 0;
      const snapshot = { overview: ov.overview, days: dy.days, campaigns: cp.campaigns, campaignTotal: nextTotal };
      completeRef.current.set(key, snapshot);
      setOverview(snapshot.overview);
      setDays(snapshot.days);
      setCampaigns(snapshot.campaigns);
      setCampaignTotal(snapshot.campaignTotal);
      // Fresh per-campaign breakdown so both stacked charts update too;
      // failure degrades to account totals, never an error panel.
      try {
        const raw = await fetchBreakdownRaw(range.from, range.to);
        if (genAtStart !== liveGenRef.current) return false;
        raw.key = key;
        breakdownRef.current = raw;
        buildStacks(raw, range.from, range.to, s?.covered === true, dy.days);
      } catch {
        const fallback: BreakdownRaw = { key, spendSegs: [], leadsSegs: [], totalCampaigns: 0, perCampaign: {} };
        breakdownRef.current = fallback;
        buildStacks(fallback, range.from, range.to, s?.covered === true, dy.days);
      }
      return true;
    } catch {
      return false;
    }
  }

  // Watch sync-status until a fetch NEWER than the live request publishes
  // for today's scope, then silently swap in the fresh figures. Bounded
  // (~90s); failures/timeouts preserve currently displayed data.
  async function pollLive(genAtStart: number, requestedMs: number, requestId: string | null) {
    let misses = 0;
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      if (genAtStart !== liveGenRef.current) return;
      try {
        const sy = await withTimeout(loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: "account",
        }), 15000, "Sync status");
        if (genAtStart !== liveGenRef.current) return;
        misses = 0;
        const s = (sy.sync ?? null) as {
          last_success_at?: string | null; scope_synced_at?: string | null; scope_fetched_at?: string | null;
          status?: string; pending?: boolean; covered?: boolean | null; fresh?: boolean | null;
          refresh_request_id?: string | null; refresh_requested_at?: string | null;
        } | null;
        const displayedAt =
          (s?.scope_fetched_at as string | undefined)
          ?? (s?.scope_synced_at as string | undefined)
          ?? (s?.last_success_at as string | undefined) ?? null;
        setSyncInfo((prev) => ({
          ...(prev ?? {}),
          // "Last synced" advances only from the published scope fetch —
          // never from queue time or an unrelated job.
          last_synced_at: displayedAt ?? prev?.last_synced_at ?? null,
          scope_synced_at: ((s?.scope_synced_at ?? s?.scope_fetched_at) as string | undefined) ?? prev?.scope_synced_at ?? null,
          status: typeof s?.status === "string" ? s.status : prev?.status,
          pending: !!s?.pending,
          covered: (s?.covered as boolean | null | undefined) ?? null,
          fresh: (s?.fresh as boolean | null | undefined) ?? null,
          refresh_request_id: (s?.refresh_request_id as string | undefined) ?? null,
          refresh_requested_at: (s?.refresh_requested_at as string | undefined) ?? null,
        }));
        const fetchedMs = displayedAt ? Date.parse(displayedAt) : NaN;
        const published =
          Number.isFinite(fetchedMs) && fetchedMs > requestedMs
          && (requestId == null || s?.refresh_request_id == null || s.refresh_request_id === requestId);
        if (published && !s?.pending && s?.status !== "running") {
          await silentReloadToday(genAtStart);
          return;
        }
        if (s?.status === "failed" && !s?.pending) {
          // Preserve last valid figures; server backoff gates the retry.
          return;
        }
      } catch {
        misses += 1;
        if (misses >= 3) return;
      }
    }
  }

  // One live Today tick: server dedupes (running/queued/backoff/fresh
  // paths return without a new Meta call); queued/running ticks poll for
  // the publish and silently reload. Never overlaps itself.
  async function liveTick() {
    if (preset !== "today" || !adAccount || liveInFlightRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const gen = liveGenRef.current;
    liveInFlightRef.current = true;
    const tickStartedAt = Date.now();
    try {
      const res = await postLiveToday(adAccount);
      if (gen !== liveGenRef.current) return;
      if (res.fresh) {
        // Another tab/user/cron published seconds ago: quietly resync the
        // header timestamp from that published fetch, nothing else.
        await pollLive(gen, tickStartedAt - META_ADS_LIVE_INTERVAL_MS, null);
        return;
      }
      if (res.backoff) return;
      const requestedMs = res.requested_at ? Date.parse(res.requested_at) : NaN;
      await pollLive(gen, Number.isFinite(requestedMs) ? requestedMs : tickStartedAt, res.request_id ?? null);
    } catch {
      // Preserve displayed data; the next 60s tick retries.
    } finally {
      if (gen === liveGenRef.current) liveInFlightRef.current = false;
    }
  }

  // Live Today loop: immediate fetch on select, then every 60s while the
  // tab is visible. Cleanup (leave page / switch range or account /
  // day rollover) invalidates in-flight polls and stops the timer;
  // returning to Today starts a fresh immediate tick.
  useEffect(() => {
    if (!isOwner || preset !== "today" || !adAccount) return;
    liveGenRef.current += 1;
    liveInFlightRef.current = false;
    void liveTick();
    const timer = setInterval(() => { void liveTick(); }, META_ADS_LIVE_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void liveTick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      liveGenRef.current += 1;
      liveInFlightRef.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, preset, adAccount, range.from, range.to]);

  // One Available Funds fetch: verified amounts replace the last verified
  // figure; every other outcome (postpaid/unavailable/Meta failure)
  // preserves it and flags it stale. Never overlaps itself; the server
  // dedupes identical concurrent requests across users.
  async function loadFunds() {
    if (!adAccount || fundsInFlightRef.current) return;
    const gen = fundsGenRef.current;
    fundsInFlightRef.current = true;
    try {
      const res = await loadAdsBalance(adAccount);
      if (gen !== fundsGenRef.current) return;
      if (res.status === "verified") {
        const verified = { amount: res.amount, currency: res.currency, fetchedAt: res.fetchedAt };
        fundsVerifiedRef.current = verified;
        setFundsVerified(verified);
        setFundsStale(false);
      } else if (fundsVerifiedRef.current) {
        setFundsStale(true);
      }
    } catch {
      if (gen === fundsGenRef.current && fundsVerifiedRef.current) {
        setFundsStale(true);
      }
    } finally {
      if (gen === fundsGenRef.current) fundsInFlightRef.current = false;
    }
  }

  // Live Available Funds loop: fetch on open and whenever the ad account
  // changes, then every 60s while the tab is visible (immediate tick on
  // becoming visible again). Independent of the selected date range.
  useEffect(() => {
    if (!isOwner || !adAccount) return;
    fundsGenRef.current += 1;
    fundsInFlightRef.current = false;
    fundsVerifiedRef.current = null;
    setFundsVerified(null);
    setFundsStale(false);
    void loadFunds();
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void loadFunds();
    }, META_ADS_LIVE_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void loadFunds();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      fundsGenRef.current += 1;
      fundsInFlightRef.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, adAccount]);

  const cf = syncInfo?.last_covered_from ?? null;
  const ct = syncInfo?.last_covered_to ?? null;
  const scopeCovered =
    (syncInfo?.covered as boolean | null | undefined) ??
    (cf && ct ? cf <= range.from && range.to <= ct : null);
  // The queued/running indicators and the terminal refresh message are
  // mutually exclusive by construction: while a sync is active the line
  // shows queued/syncing; the success/failure message appears only after
  // the worker settles (see pollForFresh / reloadCovered guards).
  const isSyncActive = !!syncInfo?.pending || syncInfo?.status === "running";
  const queueLabel = syncInfo?.status === "running"
    ? "Syncing…"
    : syncInfo?.pending
      ? "Refresh queued"
      : autoState === "loading"
        ? "Updating…"
        : null;

  // Stacked-chart view models: campaign colors come from one shared
  // map so a campaign keeps its color across both charts and reloads.
  const spendSegments = useMemo(
    () => (spendStack?.segments ?? []).map((s) => ({ key: s.id, label: s.name ?? s.id, color: stackColors.get(s.id) ?? "#2563eb" })),
    [spendStack, stackColors],
  );
  const leadsSegments = useMemo(
    () => (leadsStack?.segments ?? []).map((s) => ({ key: s.id, label: s.name ?? s.id, color: stackColors.get(s.id) ?? "#2563eb" })),
    [leadsStack, stackColors],
  );
  const spendOther = spendStack && spendStack.hasOther ? { label: "Other", color: OTHERS_COLOR } : null;
  const leadsOther = leadsStack && leadsStack.hasOther ? { label: "Other", color: OTHERS_COLOR } : null;

  if (profileLoading) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <SkeletonCard key={i} />
        ))}
      </div>
    );
  }

  if (isDenied) {
    return <EmptyState title="Owner only" hint="Only the account owner can view Meta Ads Analytics." />;
  }

  const totalPages = Math.max(1, Math.ceil(campaignTotal / campaignPageSize));

  // Verified empty: the exact scope is covered AND fresh yet the cache
  // holds no known metric (NULL, never zero-filled). This is confirmed
  // zero activity — distinct from missing metrics (some NULLs among known
  // values), incomplete reporting (uncovered range), stale scopes (covered
  // but not fresh — still revalidating), and unsynced ranges. Missing data
  // is never presented as verified zero.
  const overviewMetricsNull =
    overview != null &&
    overview.spend == null &&
    (overview as AdsOverview).leads_onsite == null &&
    overview.impressions == null &&
    overview.clicks_all == null &&
    overview.link_clicks == null;
  const scopeFresh = syncInfo?.fresh ?? scopeCovered;
  const isVerifiedEmpty =
    !loading && !error && overview != null && overviewMetricsNull &&
    days.length === 0 && scopeCovered === true && scopeFresh === true && !isSyncActive;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Meta Ads Analytics</h1>
        <div className="flex flex-wrap items-center gap-2">
          {preset === "custom" ? (
            <>
              <Input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="h-9 w-36" aria-label="Custom start date" />
              <Input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="h-9 w-36" aria-label="Custom end date" />
            </>
          ) : null}
          <Select value={preset} onValueChange={(v) => setPreset(v as AdsDatePreset)}>
            <SelectTrigger className="h-9 w-44" aria-label="Select date range"><SelectValue>{PRESETS.find((p) => p.value === preset)?.label ?? preset}</SelectValue></SelectTrigger>
            <SelectContent>
              {PRESETS.map((p) => (
                <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={handleRefresh} disabled={refreshing || !adAccount} size="sm" className="min-h-[36px]">
            {refreshing ? (<><Loader2 className="size-4 animate-spin" /> Refreshing…</>) : (<><RefreshCw className="size-4" /> Refresh</>)}
          </Button>
        </div>
      </div>
      <DashboardTabs />

      {/* Scope + freshness line. Queued/syncing and the terminal refresh
          message are mutually exclusive: while a sync is active the line
          shows queued/syncing; success/failure appears only after it
          settles. "Last synced" is the newest fetch for the DISPLAYED
          scope, never an unrelated job's timestamp. */}
      <p className="text-xs text-muted-foreground" aria-live="polite">
        <CalendarDays className="mr-1 inline size-3.5" aria-hidden="true" />
        {formatDisplayDate(range.from)} → {formatDisplayDate(range.to)} ({activeAccount?.timezone ?? "account timezone"})
        {syncInfo?.last_synced_at ? <> · Last synced: {formatLastSynced(syncInfo.last_synced_at)}</> : " · Sync pending"}
        {queueLabel ? ` · ${queueLabel}` : null}
        {!isSyncActive && refreshMsg ? <> · <span role="status">{refreshMsg}</span></> : null}
      </p>

      {accountsLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      ) : accountsError ? (
        <div className="space-y-3 py-8 text-center">
          <p className="text-sm text-destructive" role="alert">{accountsError}</p>
          <Button variant="outline" size="sm" onClick={() => window.location.reload()}>Retry</Button>
        </div>
      ) : accounts.length === 0 ? (
        <>
          <EmptyState
            title="No advertising account connected"
            hint="Connect a Meta ad account to start seeing advertising performance."
          />
          <div className="flex justify-center">
            <Button render={<Link href="/settings?tab=meta-lead-ads&ads_subtab=ad-accounts" />} className="min-h-[40px]">
              Connect Ad Account
            </Button>
          </div>
        </>
      ) : loading ? (
        <div className="space-y-3" role="status" aria-live="polite">
          {autoState === "loading" ? (
            <p className="py-2 text-center text-sm text-muted-foreground">Loading advertising data…</p>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <SkeletonCard key={i} />
            ))}
          </div>
        </div>
      ) : error || autoState === "error" ? (
        <div className="space-y-3 py-8 text-center">
          <p className="text-sm text-destructive" role="alert">
            {error ?? "Unable to load advertising data."}
          </p>
          <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
        </div>
      ) : !overview || isVerifiedEmpty ? (
        <div className="space-y-3 py-12 text-center">
          <p className="text-sm text-muted-foreground">
            No advertising activity in this range (verified by a completed sync).
          </p>
        </div>
      ) : (
        <>
          {/* Primary KPIs — strongest visual hierarchy.
              Available Funds is LIVE (current prepaid stored balance from
              the verified type-20 display string; range-independent, own
              60s loop + Refresh refetch, stale-flagged on failure — never
              from `balance`). The analytics cards below keep their
              existing calculations; the retired balance backend/parser
              was verified correct-source before reuse. */}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <PrimaryStat
              title="Available Funds"
              value={fundsVerified ? fmtMoney(fundsVerified.amount, fundsVerified.currency) : "N/A"}
              stale={fundsStale && fundsVerified !== null}
            />
            <PrimaryStat title="Total Ad Spend" value={fmtMoney(overview.spend, currency)} />
            <PrimaryStat title="Total Leads" value={fmtInt((overview as AdsOverview).leads_onsite)} />
            <PrimaryStat title="Cost per Lead" value={overview.cost_per_lead == null ? "N/A" : fmtMoney(overview.cost_per_lead, currency)} />
          </div>
          {/* Charts */}
          <div className="grid gap-3 xl:grid-cols-2">
            <DailyBarCard title="Daily Ad Spend" data={spendStack?.rows ?? []} segments={spendSegments} other={spendOther} currency={currency} isLeads={false} />
            <DailyBarCard title="Daily Lead Volume" data={leadsStack?.rows ?? []} segments={leadsSegments} other={leadsOther} currency={currency} isLeads />
          </div>
          {/* Campaign table */}
          <Card>
            <CardContent className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold">Campaign Performance</h2>
                  {campaignVisibility === "activity" ? (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Only campaigns with verified activity in this range.
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Select value={campaignVisibility} onValueChange={(v) => setCampaignVisibility((v as CampaignVisibility) || "all")}>
                    <SelectTrigger className="w-[190px]" aria-label="Campaign inventory filter"><SelectValue>{{ all: "All Campaigns", active: "Active Campaigns", paused: "Paused Campaigns", activity: "Campaigns with Activity" }[campaignVisibility]}</SelectValue></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Campaigns</SelectItem>
                      <SelectItem value="active">Active Campaigns</SelectItem>
                      <SelectItem value="paused">Paused Campaigns</SelectItem>
                      <SelectItem value="activity">Campaigns with Activity</SelectItem>
                    </SelectContent>
                  </Select>
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input placeholder="Search campaigns" value={campaignSearch} onChange={(e) => setCampaignSearch(e.target.value)} className="pl-9 sm:w-64" aria-label="Search campaigns" />
                  </div>
                </div>
              </div>
              <div className="hidden overflow-x-auto md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead><SortButton label="Campaign" active={campaignSort === "campaign_name"} dir={campaignDir} onClick={() => toggleSort("campaign_name")} /></TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right"><SortButton label="Spend" active={campaignSort === "spend"} dir={campaignDir} onClick={() => toggleSort("spend")} /></TableHead>
                      <TableHead className="text-right"><SortButton label="Leads" active={campaignSort === "leads_onsite"} dir={campaignDir} onClick={() => toggleSort("leads_onsite")} /></TableHead>
                      <TableHead className="text-right"><SortButton label="CPL" active={campaignSort === "cost_per_lead"} dir={campaignDir} onClick={() => toggleSort("cost_per_lead")} /></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {campaigns.length === 0 ? (
                      <TableRow><TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">No campaigns with activity in this range.</TableCell></TableRow>
                    ) : (
                      campaigns.map((c) => (
                        <TableRow key={c.campaign_id}>
                          <TableCell className="max-w-64 font-medium break-words">{c.campaign_name ?? c.campaign_id}</TableCell>
                          <TableCell><StatusBadge status={c.status} /></TableCell>
                          <TableCell className="text-right tabular-nums">{fmtMoney(c.spend, currency)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtInt(c.leads_onsite)}</TableCell>
                          <TableCell className="text-right tabular-nums">{c.cost_per_lead == null ? "N/A" : fmtMoney(c.cost_per_lead, currency)}</TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
              <div className="space-y-3 md:hidden">
                {campaigns.length === 0 ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">No campaigns with activity in this range.</p>
                ) : (
                  campaigns.map((c) => (
                    <Card key={c.campaign_id}>
                      <CardContent className="space-y-2 p-4">
                        <div className="flex items-start justify-between gap-2">
                          <p className="min-w-0 flex-1 text-sm font-semibold break-words">{c.campaign_name ?? c.campaign_id}</p>
                          <StatusBadge status={c.status} />
                        </div>
                        <dl className="grid grid-cols-2 gap-2 text-sm">
                          <div><dt className="text-[11px] text-muted-foreground">Spend</dt><dd className="tabular-nums font-medium">{fmtMoney(c.spend, currency)}</dd></div>
                          <div><dt className="text-[11px] text-muted-foreground">Leads</dt><dd className="tabular-nums font-medium">{fmtInt(c.leads_onsite)}</dd></div>
                          <div><dt className="text-[11px] text-muted-foreground">CPL</dt><dd className="tabular-nums">{c.cost_per_lead == null ? "N/A" : fmtMoney(c.cost_per_lead, currency)}</dd></div>
                        </dl>
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <p className="text-muted-foreground" aria-live="polite">
                  {campaignTotal === 0 ? "No campaigns" : `${(campaignPage - 1) * campaignPageSize + 1}–${Math.min(campaignTotal, campaignPage * campaignPageSize)} of ${campaignTotal}`}
                </p>
                <div className="flex items-center gap-2">
                  <Select value={String(campaignPageSize)} onValueChange={(v) => setCampaignPageSize(Number(v ?? 0) || 25)}>
                    <SelectTrigger className="w-[110px]" aria-label="Campaigns per page"><SelectValue>{`${campaignPageSize} / page`}</SelectValue></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="25">25 / page</SelectItem>
                      <SelectItem value="50">50 / page</SelectItem>
                      <SelectItem value="100">100 / page</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button variant="outline" size="sm" disabled={campaignPage <= 1} onClick={() => setCampaignPage((p) => Math.max(1, p - 1))} aria-label="Previous page">
                    <ChevronLeft className="size-4" />
                  </Button>
                  <span className="tabular-nums">Page {campaignPage} of {totalPages}</span>
                  <Button variant="outline" size="sm" disabled={campaignPage >= totalPages} onClick={() => setCampaignPage((p) => Math.min(totalPages, p + 1))} aria-label="Next page">
                    <ChevronRight className="size-4" />
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );

  function toggleSort(key: string) {
    if (campaignSort === key) {
      setCampaignDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setCampaignSort(key);
      setCampaignDir("desc");
    }
  }
}

function SortButton({ label, active, dir, onClick }: { label: string; active: boolean; dir: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1 font-medium hover:text-foreground" aria-label={`Sort by ${label}`}>
      {label}
      {active ? (
        dir === "desc" ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />
      ) : null}
    </button>
  );
}
