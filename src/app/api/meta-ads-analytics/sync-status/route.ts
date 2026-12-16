// GET /api/meta-ads-analytics/sync-status?ad_account=&from=&to=&level=&campaign=
// Owner-only. Freshness + pending state for the header (never live metrics).
// Optional scope pins the exact coverage check so the UI can distinguish a
// missing cache row from a confirmed zero — and reports timestamp-based
// freshness (today/recent vs immutable history) so a stale today is never
// presented as permanently fresh. Also reports the newest successful fetch
// for the DISPLAYED scope (scope_synced_at) so "Last synced" reflects the
// rendered data, plus the tracked manual-refresh request id/timestamp so a
// new Refresh can only be satisfied by a fetch NEWER than the request.
import { NextResponse } from "next/server";

import { errorResponse, requireOwnerContext, validatedAdAccountId, validatedRange } from "@/lib/meta-ads-analytics/api-auth";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import {
  evaluateScopeFreshness,
  freshnessTodayKey,
  parseFetchMs,
} from "@/lib/meta-ads-analytics/freshness";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const ctx = await requireOwnerContext();
    const url = new URL(request.url);
    const adAccountId = validatedAdAccountId(url.searchParams.get("ad_account"));
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    const fromRaw = url.searchParams.get("from");
    const toRaw = url.searchParams.get("to");
    const hasScope = fromRaw != null || toRaw != null;
    const range = hasScope ? validatedRange(fromRaw, toRaw) : null;
    if (hasScope && !range) return NextResponse.json({ error: "Invalid date range." }, { status: 400 });
    const levelRaw = (url.searchParams.get("level") ?? "account").trim();
    const level = levelRaw === "campaign" ? "campaign" : "account";
    const rawCampaign = (url.searchParams.get("campaign") ?? "").trim();
    const campaign = rawCampaign && /^(\d{5,30})$/.test(rawCampaign) ? rawCampaign : null;

    // Non-secret metadata only (view excludes the token by construction).
    // Service-role read: the connection table itself has no client SELECT.
    const admin = supabaseAdmin();
    const { data: accounts } = await admin
      .from("meta_ads_account_list")
      .select("account_name,currency,timezone,status,last_error,last_synced_at")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .limit(1);
    const row = (Array.isArray(accounts) ? accounts[0] : null) as Record<string, unknown> | null;
    if (!row) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });

    const { data, error } = await ctx.supabase.rpc("get_meta_ads_sync_status", {
      p_ad_account_id: adAccountId,
      p_from: range?.from ?? null,
      p_to: range?.to ?? null,
      p_level: level,
      p_object_id: campaign,
    });
    if (error) throw error;
    const sync = (Array.isArray(data) ? data[0] : null) as Record<string, unknown> | null;

    // Scope freshness: newest successful fetch for the requested scope.
    // Daily MAX(fetched_at) when rows exist, else the coverage ledger
    // timestamp (verified-empty scopes). Both age equally — a genuine zero
    // never blocks a future re-sync.
    let fresh: boolean | null = null;
    let staleReason: string | null = null;
    let scopeSyncedAt: string | null = null;
    let scopeFetchedAt: string | null = null;
    if (range) {
      const timeZone = typeof row.timezone === "string" && row.timezone ? row.timezone : "UTC";
      const todayKey = freshnessTodayKey(timeZone);
      let newestMs: number | null = null;
      let newestIso: string | null = null;
      try {
        const { data: daily } = await admin
          .from("meta_ads_insights_daily")
          .select("fetched_at")
          .eq("account_id", ctx.accountId)
          .eq("ad_account_id", adAccountId)
          .eq("level", "account")
          .gte("date_start", range.from)
          .lte("date_start", range.to)
          .order("fetched_at", { ascending: false })
          .limit(1);
        const rows = (Array.isArray(daily) ? daily : []) as Array<{ fetched_at?: string | null }>;
        if (rows.length > 0 && rows[0]?.fetched_at) {
          newestMs = parseFetchMs(rows[0].fetched_at);
          newestIso = typeof rows[0].fetched_at === "string" ? rows[0].fetched_at : null;
        }
      } catch {
        // Fall through to coverage timestamp.
      }
      if (newestMs == null) {
        try {
          const { data: covData } = await ctx.supabase.rpc("get_meta_ads_coverage", {
            p_ad_account_id: adAccountId,
            p_from: range.from,
            p_to: range.to,
          });
          const cov = (Array.isArray(covData) ? covData[0] : null) as { last_synced_at?: string | null } | null;
          if (cov?.last_synced_at) {
            newestMs = parseFetchMs(cov.last_synced_at);
            newestIso = cov.last_synced_at;
          }
        } catch {
          // Leave newest null → freshness reports missing.
        }
      }
      scopeSyncedAt = newestIso;
      scopeFetchedAt = newestIso;
      const covered = (sync?.covered as boolean | null | undefined) ?? null;
      const f = evaluateScopeFreshness({
        covered, from: range.from, to: range.to, todayKey, newestFetchMs: newestMs,
      });
      fresh = f.fresh;
      staleReason = f.reason;
    }

    return NextResponse.json(
      {
        account: row,
        sync: {
          ...(sync ?? null),
          fresh,
          stale_reason: staleReason,
          scope_synced_at: scopeSyncedAt,
          scope_fetched_at: scopeFetchedAt,
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
