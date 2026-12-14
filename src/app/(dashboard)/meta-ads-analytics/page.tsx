"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Eye,
  Loader2,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { useAuth } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/dashboard/empty-state";
import { DashboardTabs } from "@/components/dashboard/dashboard-tabs";
import { SkeletonCard } from "@/components/dashboard/skeleton";
import {
  loadAdsAccounts,
  loadAdsCampaigns,
  loadAdsDaily,
  loadAdsOverview,
  loadAdsSyncStatus,
  postAdsRefresh,
  requestAdsCoverage,
  resolveAdsRange,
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
  { value: "custom", label: "Custom Date Range" },
];

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

function fmtInt(v: unknown): string {
  const n = num(v);
  return n === null ? "N/A" : Math.trunc(n).toLocaleString("en-IN");
}

function fmtMoney(v: unknown, currency: string | null): string {
  const n = num(v);
  if (n === null) return "N/A";
  try {
    return new Intl.NumberFormat(currency?.toUpperCase() === "INR" ? "en-IN" : "en-US", {
      style: "currency",
      currency: (currency || "USD").toUpperCase(),
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    return `${currency ?? ""} ${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`.trim();
  }
}

function fmtPct(v: unknown): string {
  const n = num(v);
  return n === null ? "N/A" : `${n.toFixed(2)}%`;
}

function fmtFreq(v: unknown): string {
  const n = num(v);
  return n === null ? "N/A" : n.toFixed(2);
}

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
  const [campaignFilter, setCampaignFilter] = useState<string>("all");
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
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const [syncInfo, setSyncInfo] = useState<{
    last_synced_at?: string | null;
    status?: string;
    pending?: boolean;
    covered?: boolean | null;
    last_covered_from?: string | null;
    last_covered_to?: string | null;
  } | null>(null);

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
        if (d.accounts.length > 0 && !adAccount) setAdAccount(d.accounts[0].ad_account_id);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(campaignSearch.trim()), 400);
    return () => clearTimeout(t);
  }, [campaignSearch]);

  useEffect(() => {
    setCampaignPage(1);
  }, [debouncedSearch, campaignSort, campaignDir, campaignVisibility, campaignPageSize, adAccount, range.from, range.to, campaignFilter]);

  // Complete snapshots keyed by exact coverage scope. Shown with their
  // freshness timestamp while a background revalidation runs; never mixed
  // across scopes (switching scope always starts from skeletons).
  const completeRef = useRef(new Map<string, { overview: AdsOverview | null; days: AdsDay[]; campaigns: AdsCampaignRow[]; campaignTotal: number }>());
  const loadGenRef = useRef(0);
  const autoInFlightRef = useRef<string | null>(null);
  const [autoState, setAutoState] = useState<"idle" | "loading" | "error">("idle");

  const load = useCallback(async () => {
    if (!isOwner || !adAccount) return;
    const gen = ++loadGenRef.current;
    const camp = campaignFilter === "all" ? null : campaignFilter;
    const key = `${adAccount}|${range.from}|${range.to}|${camp ?? "all"}`;
    // A new reporting scope never inherits another scope's figures:
    // clear first so skeletons (never stale numbers) paint immediately.
    // Same-scope background reloads below keep data visible instead.
    setLoading(true);
    setError(null);
    setOverview(null);
    setDays([]);
    setCampaigns([]);
    setCampaignTotal(0);
    setAutoState("idle");
    try {
      // Bounded first paint: a stalled API must surface the error panel
      // with Retry, never hang on skeletons.
      const [ov, dy, cp, sy] = await withTimeout(Promise.all([
        loadAdsOverview({ ad_account: adAccount, from: range.from, to: range.to, campaign: camp }),
        loadAdsDaily({ ad_account: adAccount, from: range.from, to: range.to, campaign: camp }),
        loadAdsCampaigns({
          ad_account: adAccount, from: range.from, to: range.to,
          search: debouncedSearch || null, sort: campaignSort, dir: campaignDir,
          page: campaignPage, page_size: campaignPageSize, visibility: campaignVisibility,
        }),
        loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: camp ? "campaign" : "account",
          campaign: camp,
        }).catch(() => ({ account: null, sync: null })),
      ]), 45000, "Dashboard data");
      if (gen !== loadGenRef.current) return;
      const sync = (sy.sync ?? null) as {
        last_success_at?: string | null;
        status?: string;
        pending?: boolean;
        covered?: boolean | null;
        last_covered_from?: string | null;
        last_covered_to?: string | null;
      } | null;
      const acct = (sy.account ?? null) as { last_synced_at?: string | null } | null;
      const syncState = {
        last_synced_at: (sync?.last_success_at as string | undefined) ?? acct?.last_synced_at ?? null,
        status: typeof sync?.status === "string" ? (sync.status as string) : undefined,
        pending: !!sync?.pending,
        covered: (sync?.covered as boolean | null | undefined) ?? null,
        last_covered_from: (sync?.last_covered_from as string | undefined) ?? null,
        last_covered_to: (sync?.last_covered_to as string | undefined) ?? null,
      };
      setSyncInfo(syncState);

      if (syncState.covered) {
        // Complete cache for this exact scope: render with its timestamp.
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
            await reloadCovered(key, camp);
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
  }, [isOwner, adAccount, range.from, range.to, campaignFilter, debouncedSearch, campaignSort, campaignDir, campaignPage, campaignPageSize, campaignVisibility]);

  // Reload after the worker completes the missing span: re-read everything
  // and render only when the scope reports complete.
  async function reloadCovered(key: string, camp: string | null) {
    try {
      const [ov, dy, cp, sy] = await withTimeout(Promise.all([
        loadAdsOverview({ ad_account: adAccount, from: range.from, to: range.to, campaign: camp }),
        loadAdsDaily({ ad_account: adAccount, from: range.from, to: range.to, campaign: camp }),
        loadAdsCampaigns({
          ad_account: adAccount, from: range.from, to: range.to,
          search: debouncedSearch || null, sort: campaignSort, dir: campaignDir,
          page: campaignPage, page_size: campaignPageSize, visibility: campaignVisibility,
        }),
        loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: camp ? "campaign" : "account",
          campaign: camp,
        }).catch(() => ({ account: null, sync: null })),
      ]), 45000, "Dashboard data");
      const covered = !!((sy.sync ?? null) as { covered?: boolean | null } | null)?.covered;
      if (!covered) {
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
      const sync = (sy.sync ?? null) as { last_success_at?: string | null; status?: string; pending?: boolean; covered?: boolean | null } | null;
      setSyncInfo((prev) => ({
        ...(prev ?? {}),
        last_synced_at: (sync?.last_success_at as string | undefined) ?? prev?.last_synced_at ?? null,
        status: typeof sync?.status === "string" ? sync.status : prev?.status,
        pending: !!sync?.pending,
        covered: (sync?.covered as boolean | null | undefined) ?? null,
      }));
      setAutoState("idle");
      setRefreshMsg("Fresh data loaded.");
      setLoading(false);
    } catch {
      setAutoState("error");
      setLoading(false);
    }
  }

  // Ask the server to queue exactly the missing span, then poll until the
  // ledger reports the scope complete. Bounded (~5 minutes). Returns true
  // only when coverage is confirmed — never on partial data.
  async function ensureAndPoll(genAtStart: number, from: string, to: string): Promise<boolean> {
    const camp = campaignFilter === "all" ? null : campaignFilter;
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
          level: camp ? "campaign" : "account",
          campaign: camp,
        }), 15000, "Sync status");
        const s = (sy.sync ?? null) as { status?: string; pending?: boolean; covered?: boolean | null; last_success_at?: string | null } | null;
        if (s?.covered) return true;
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
    try {
      const res = await postAdsRefresh(adAccount, range.from, range.to);
      const r = res as { pending?: boolean; cooldown?: boolean; queued?: boolean; message?: string; retryInSec?: number };
      if (r.pending) {
        setRefreshMsg("A synchronization is already running. Watching for fresh data…");
        void pollForFresh();
      } else if (r.cooldown) {
        setRefreshMsg(typeof r.message === "string" ? r.message : "Recently synchronized. Please wait a few minutes.");
      } else {
        setRefreshMsg("Sync queued. Watching for fresh data…");
        void pollForFresh();
      }
    } catch (err) {
      setRefreshMsg(err instanceof Error ? err.message : "Refresh failed.");
    } finally {
      setRefreshing(false);
    }
  }

  // After a manual refresh, poll until the ledger reports the requested
  // scope complete, then reload (cached data stays visible meanwhile).
  // Bounded: ~5 minutes. Unified with the automatic flow: coverage — not
  // timestamps — decides when the data is complete.
  async function pollForFresh() {
    const startedAt = Date.now();
    const camp = campaignFilter === "all" ? null : campaignFilter;
    let misses = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10000));
      let sy: Awaited<ReturnType<typeof loadAdsSyncStatus>> | null = null;
      try {
        sy = await withTimeout(loadAdsSyncStatus(adAccount, {
          from: range.from, to: range.to,
          level: camp ? "campaign" : "account",
          campaign: camp,
        }), 15000, "Sync status");
        misses = 0;
        const s = (sy.sync ?? null) as { last_success_at?: string | null; status?: string; pending?: boolean; covered?: boolean | null } | null;
        const sync = {
          last_synced_at: (s?.last_success_at as string | undefined) ?? null,
          status: typeof s?.status === "string" ? (s.status as string) : undefined,
          pending: !!s?.pending,
          covered: (s?.covered as boolean | null | undefined) ?? null,
        };
        setSyncInfo((prev) => ({ ...(prev ?? {}), ...sync }));
        if (sync.covered) {
          setRefreshMsg("Fresh data loaded.");
          await load();
          return;
        }
        if (Date.now() - startedAt > 120000 && sync.pending) {
          setRefreshMsg("Sync queued — waiting for the worker. Cached data stays visible meanwhile.");
        }
        if (s?.status === "failed" && !sync.pending) {
          setRefreshMsg("Synchronization failed for this range. Please try again.");
          await load();
          return;
        }
      } catch {
        misses += 1;
        if (misses >= 5) {
          setRefreshMsg("Status checks are timing out. Please check your connection and try again.");
          return;
        }
        continue;
      }
    }
    setRefreshMsg("Sync is still queued behind the worker — the dashboard will refresh on your next visit.");
    await load();
  }

  const campaignOptions = useMemo(() => {
    const seen = new Map<string, string | null>();
    for (const c of campaigns) {
      if (!seen.has(c.campaign_id)) seen.set(c.campaign_id, c.campaign_name);
    }
    return [...seen.entries()];
  }, [campaigns]);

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

  // Verified empty: the exact scope is covered by a completed sync yet the
  // cache holds no known metric (NULL, never zero-filled). This is confirmed
  // zero activity — distinct from missing metrics (some NULLs among known
  // values), incomplete reporting (uncovered range) and unsynced ranges.
  const overviewMetricsNull =
    overview != null &&
    overview.spend == null &&
    (overview as AdsOverview).leads_onsite == null &&
    overview.impressions == null &&
    overview.clicks_all == null &&
    overview.link_clicks == null;
  const cf = syncInfo?.last_covered_from ?? null;
  const ct = syncInfo?.last_covered_to ?? null;
  const scopeCovered =
    (syncInfo?.covered as boolean | null | undefined) ??
    (cf && ct ? cf <= range.from && range.to <= ct : null);
  const isVerifiedEmpty =
    !loading && !error && overview != null && overviewMetricsNull &&
    days.length === 0 && scopeCovered === true && !syncInfo?.pending;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Meta Ads Analytics</h1>
        <p className="mt-1 text-sm text-muted-foreground">Track advertising spend, lead generation and campaign performance.</p>
      </div>
      <DashboardTabs />

      {/* Header controls */}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <div className="min-w-44 flex-1 space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">Ad account</p>
            <Select value={adAccount} onValueChange={(v) => setAdAccount(typeof v === "string" ? v : "")} disabled={accountsLoading || accounts.length === 0}>
              <SelectTrigger aria-label="Select ad account"><SelectValue placeholder={accountsLoading ? "Loading…" : "Select account"}>{activeAccount ? `${activeAccount.account_name ?? activeAccount.ad_account_id} (${activeAccount.currency ?? "?"})` : undefined}</SelectValue></SelectTrigger>
              <SelectContent>
                {accounts.map((a) => (
                  <SelectItem key={a.ad_account_id} value={a.ad_account_id}>
                    {a.account_name ?? a.ad_account_id} ({a.currency ?? "?"})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-36 flex-1 space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">Date range</p>
            <Select value={preset} onValueChange={(v) => setPreset(v as AdsDatePreset)}>
              <SelectTrigger aria-label="Select date range"><SelectValue>{PRESETS.find((p) => p.value === preset)?.label ?? preset}</SelectValue></SelectTrigger>
              <SelectContent>
                {PRESETS.map((p) => (
                  <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {preset === "custom" ? (
            <>
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">From</p>
                <Input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="w-40" aria-label="Custom start date" />
              </div>
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">To</p>
                <Input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="w-40" aria-label="Custom end date" />
              </div>
            </>
          ) : null}
          <div className="min-w-44 flex-1 space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">Campaign</p>
            <Select value={campaignFilter} onValueChange={(v) => setCampaignFilter(typeof v === "string" && v ? v : "all")}>
              <SelectTrigger aria-label="Filter by campaign"><SelectValue placeholder="All campaigns">{campaignFilter === "all" ? "All campaigns" : (campaignOptions.find(([id]) => id === campaignFilter)?.[1] ?? campaignFilter)}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All campaigns</SelectItem>
                {campaignOptions.map(([id, name]) => (
                  <SelectItem key={id} value={id}>{name ?? id}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={handleRefresh} disabled={refreshing || !adAccount} className="min-h-[40px]">
            {refreshing ? (<><Loader2 className="size-4 animate-spin" /> Refreshing…</>) : (<><RefreshCw className="size-4" /> Refresh</>)}
          </Button>
        </CardContent>
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2 text-xs text-muted-foreground">
          <CalendarDays className="size-3.5" />
          <span>{range.from} → {range.to} ({activeAccount?.timezone ?? "account timezone"})</span>
          <span aria-live="polite">
            {syncInfo?.last_synced_at ? ` · Last synced ${new Date(syncInfo.last_synced_at).toLocaleString()}` : " · Sync pending"}
          </span>
          {syncInfo?.pending ? <span> · Sync in progress…</span> : null}
          {autoState === "loading" ? <span> · Updating…</span> : null}
          {refreshMsg ? <span role="status"> · {refreshMsg}</span> : null}
        </div>
      </Card>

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
          {/* Primary KPIs — strongest visual hierarchy */}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <PrimaryStat title="Amount Spent" value={fmtMoney(overview.spend, currency)} icon={CircleDollarSign} subtitle={`${range.label} · ${currency}`} />
            <PrimaryStat title="On-Meta Leads" value={fmtInt((overview as AdsOverview).leads_onsite)} icon={Users} subtitle="onsite_conversion.lead_grouped" />
            <PrimaryStat title="Cost per Lead" value={overview.cost_per_lead == null ? "N/A" : fmtMoney(overview.cost_per_lead, currency)} icon={Eye} subtitle="Spend ÷ On-Meta Leads" />
          </div>
          {/* Secondary KPIs */}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Secondary metrics">
            <SecondaryStat label="Impressions" value={fmtInt(overview.impressions)} hint="Total ad views" />
            <SecondaryStat label="Reach" value={fmtInt(overview.reach_total)} hint="Unique people reached (period)" />
            <SecondaryStat label="Frequency" value={fmtFreq(overview.frequency)} hint="Avg. views per person (period)" />
            <SecondaryStat label="CPM" value={overview.cpm == null ? "N/A" : fmtMoney(overview.cpm, currency)} hint="Cost per 1,000 impressions" />
            <SecondaryStat label="Clicks (All)" value={fmtInt(overview.clicks_all)} hint="All clicks on ads" />
            <SecondaryStat label="CTR (All)" value={fmtPct(overview.ctr_all)} hint="All clicks ÷ impressions" />
            <SecondaryStat label="CPC (All)" value={overview.cpc_all == null ? "N/A" : fmtMoney(overview.cpc_all, currency)} hint="Spend ÷ all clicks" />
            <SecondaryStat label="Link Clicks" value={fmtInt(overview.link_clicks)} hint="Outbound link clicks" />
            <SecondaryStat label="Link CTR" value={fmtPct(overview.link_ctr)} hint="Link clicks ÷ impressions" />
            <SecondaryStat label="Link CPC" value={overview.link_cpc == null ? "N/A" : fmtMoney(overview.link_cpc, currency)} hint="Spend ÷ link clicks" />
          </div>
          {/* Charts */}
          <div className="grid gap-3 xl:grid-cols-2">
            <DailyBarCard title="Daily Ad Spend" days={days} dataKey="spend" currency={currency} />
            <DailyBarCard title="Daily Lead Volume" days={days} dataKey="leads" currency={currency} />
          </div>
          <Card>
            <CardContent className="p-4">
              <h2 className="text-sm font-semibold">Daily Cost per Lead</h2>
              <div className="mt-2 h-[260px]">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={days.map((d) => ({ date: d.day.slice(5), cpl: d.cost_per_lead == null ? null : Number(d.cost_per_lead) }))}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                    <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip />
                    <Line type="monotone" dataKey="cpl" name="CPL" stroke="var(--color-primary, #2563eb)" dot={false} connectNulls />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
          {/* Campaign table */}
          <Card>
            <CardContent className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold">Campaign Performance</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {campaignVisibility === "activity"
                      ? "Only campaigns with verified activity in this range."
                      : "Full synced inventory. N/A means no verified data for this range — never estimated."}
                  </p>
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
                      <TableHead className="text-right">Impressions</TableHead>
                      <TableHead className="text-right">Reach</TableHead>
                      <TableHead className="text-right">Frequency</TableHead>
                      <TableHead className="text-right">CPM</TableHead>
                      <TableHead className="text-right">Link Clicks</TableHead>
                      <TableHead className="text-right">Link CTR</TableHead>
                      <TableHead className="text-right">Link CPC</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {campaigns.length === 0 ? (
                      <TableRow><TableCell colSpan={12} className="py-8 text-center text-sm text-muted-foreground">No campaigns with activity in this range.</TableCell></TableRow>
                    ) : (
                      campaigns.map((c) => (
                        <TableRow key={c.campaign_id}>
                          <TableCell className="max-w-64 font-medium break-words">{c.campaign_name ?? c.campaign_id}</TableCell>
                          <TableCell><StatusBadge status={c.status} /></TableCell>
                          <TableCell className="text-right tabular-nums">{fmtMoney(c.spend, currency)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtInt(c.leads_onsite)}</TableCell>
                          <TableCell className="text-right tabular-nums">{c.cost_per_lead == null ? "N/A" : fmtMoney(c.cost_per_lead, currency)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtInt(c.impressions)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtInt(c.reach)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtFreq(c.frequency)}</TableCell>
                          <TableCell className="text-right tabular-nums">{c.cpm == null ? "N/A" : fmtMoney(c.cpm, currency)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtInt(c.link_clicks)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtPct(c.link_ctr)}</TableCell>
                          <TableCell className="text-right tabular-nums">{c.link_cpc == null ? "N/A" : fmtMoney(c.link_cpc, currency)}</TableCell>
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
                          <div><dt className="text-[11px] text-muted-foreground">Impressions</dt><dd className="tabular-nums">{fmtInt(c.impressions)}</dd></div>
                          <div><dt className="text-[11px] text-muted-foreground">Reach</dt><dd className="tabular-nums">{fmtInt(c.reach)}</dd></div>
                          <div><dt className="text-[11px] text-muted-foreground">Link CTR</dt><dd className="tabular-nums">{fmtPct(c.link_ctr)}</dd></div>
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

function PrimaryStat({ title, value, icon: Icon, subtitle }: { title: string; value: string; icon: ComponentType<{ className?: string }>; subtitle: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-400">
          <Icon className="h-[18px] w-[18px]" />
        </span>
      </div>
      <p className="mt-2 text-[34px] leading-none font-bold tracking-tight tabular-nums text-foreground">{value}</p>
      <p className="mt-2 text-[13px] text-muted-foreground">{subtitle}</p>
    </div>
  );
}

function SecondaryStat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <p className="text-[13px] font-medium text-muted-foreground" title={hint}>{label}</p>
      <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-foreground">{value}</p>
    </div>
  );
}

function DailyBarCard({ title, days, dataKey, currency }: { title: string; days: AdsDay[]; dataKey: "spend" | "leads"; currency: string | null }) {
  // Missing metrics stay null (gap); confirmed zeros render as 0 bars.
  const data = days.map((d) => {
    const raw = dataKey === "spend" ? d.spend : (d as AdsDay).leads_onsite;
    const n = raw === null || raw === undefined || raw === "" ? null : Number(raw);
    return { date: d.day.slice(5), value: n === null || !Number.isFinite(n) ? null : n };
  });
  return (
    <Card>
      <CardContent className="p-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        <div className="mt-2 h-[240px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
              <XAxis dataKey="date" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip formatter={(v) => (dataKey === "spend" ? fmtMoney(Number(v), currency) : fmtInt(Number(v)))} />
              <Bar dataKey="value" name={title} fill="var(--color-primary, #2563eb)" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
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
