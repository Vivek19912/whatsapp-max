// POST /api/meta-ads-analytics/refresh
// Body: { ad_account_id, from?, to? }. Owner-only manual refresh with
// cooldown + duplicate prevention. Enqueues a job; the worker performs
// it. Never blocks on a live Meta call. Optional explicit date range
// syncs exactly that range (validated, bounded); otherwise the worker's
// default recent window applies.
//
// The response carries a refresh_request_id + requested_at. The dashboard
// polls sync-status and only declares success when a fetch NEWER than
// requested_at lands — an old coverage record or an unrelated sync can
// never satisfy a new request. Concurrent refreshes never overwrite an
// active job: a fresh running claim or an identical queued pending job is
// reused (202 + existing request id), never rewritten.
import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { freshnessTodayKey } from "@/lib/meta-ads-analytics/freshness";
import { META_ADS_MAX_RANGE_DAYS } from "@/lib/meta-ads-analytics/limits";
import { evaluateRefresh } from "@/lib/meta-ads-analytics/refresh-policy";
import { runDueSyncs } from "@/lib/meta-ads-analytics/sync";

export const dynamic = "force-dynamic";

function validActId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(?:act_)?(\d{5,25})$/);
  return m ? `act_${m[1]}` : null;
}

function validRange(from: unknown, to: unknown): { from: string; to: string } | null {
  if (from == null && to == null) return null;
  if (typeof from !== "string" || typeof to !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  if (from > to) return null;
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 > META_ADS_MAX_RANGE_DAYS) return null;
  return { from, to };
}

/**
 * Today-only immediate fetch: after queueing a Today-scoped refresh, nudge
 * the worker inline (fire-and-forget) so the fetch starts now instead of
 * waiting for the cron tick. Every other range keeps the existing
 * queue-only behavior. The atomic claim still prevents overlaps.
 */
function nudgeWorkerForToday(db: ReturnType<typeof supabaseAdmin>) {
  try {
    const config = metaAdsAnalyticsConfig();
    if (!config) return;
    void runDueSyncs({ db, config, claimedBy: "refresh-live", limit: 5 }).catch(() => {});
  } catch {
    // Queued job still runs on the regular worker tick.
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown; from?: unknown; to?: unknown } | null;
    const adAccountId = validActId(body?.ad_account_id);
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    const range = validRange(body?.from, body?.to);
    if ((body?.from != null || body?.to != null) && !range) {
      return NextResponse.json({ error: "Invalid date range." }, { status: 400 });
    }

    const admin = supabaseAdmin();
    const { data: conn } = await admin
      .from("meta_ads_account_connections")
      .select("status,timezone")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const row = conn as { status?: string; timezone?: string | null } | null;
    if (!row) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });
    if (row.status === "revoked") {
      return NextResponse.json({ error: "This ad account was disconnected. Reconnect to resume syncing." }, { status: 409 });
    }
    // Today-scoped refreshes (single account-local day) fetch immediately;
    // all other ranges keep the queue-only behavior untouched.
    const todayKey = freshnessTodayKey(row.timezone || "UTC");
    const isTodayRange = !!range && range.from === todayKey && range.to === todayKey;

    const { data: state } = await admin
      .from("meta_ads_sync_state")
      .select("status,claimed_at,last_success_at,refresh_request_id,refresh_requested_at,refresh_from,refresh_to,sync_from,sync_to,updated_at")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const st = (state ?? null) as {
      status?: string | null; claimed_at?: string | null; last_success_at?: string | null;
      refresh_request_id?: string | null; refresh_requested_at?: string | null;
      refresh_from?: string | null; refresh_to?: string | null;
      sync_from?: string | null; sync_to?: string | null; updated_at?: string | null;
    } | null;
    const decision = evaluateRefresh(
      st as { status?: string | null; claimed_at?: string | null; last_success_at?: string | null } | null,
      Date.now(),
    );
    if (decision.action === "running") {
      // A worker owns the claim right now: never overwrite its scope.
      // Return the in-flight request (or the running state) so the caller
      // can watch THIS job instead of losing it.
      return NextResponse.json({
        ok: false, pending: true, running: true, message: decision.message,
        request_id: st?.refresh_request_id ?? null,
        requested_at: st?.refresh_requested_at ?? null,
      }, { status: 202 });
    }
    // Identical scope already queued recently: dedupe, do not rewrite.
    // A different pending scope is also left untouched — overwriting it
    // would lose the first requester's job. The caller watches the active
    // job; it can retry with its own scope once the worker is free.
    if (st?.status === "pending" && st.claimed_at == null) {
      const sameScope = (st.sync_from ?? null) === (range?.from ?? null)
        && (st.sync_to ?? null) === (range?.to ?? null);
      const recent = !!st.updated_at && Date.now() - Date.parse(st.updated_at) < 5 * 60_000;
      if (sameScope && recent) {
        if (isTodayRange) nudgeWorkerForToday(admin);
        return NextResponse.json({
          ok: false, pending: true, queued: true,
          message: "A synchronization for this range is already queued.",
          request_id: st.refresh_request_id ?? null,
          requested_at: st.refresh_requested_at ?? null,
        }, { status: 202 });
      }
      if (recent) {
        return NextResponse.json({
          ok: false, pending: true, queued: true,
          message: "A synchronization is already queued. Please wait for it to finish before requesting another range.",
          request_id: st.refresh_request_id ?? null,
          requested_at: st.refresh_requested_at ?? null,
        }, { status: 202 });
      }
    }
    if (decision.action === "cooldown") {
      return NextResponse.json({ ok: false, cooldown: true, retryInSec: decision.retryInSec, message: decision.message }, { status: 429 });
    }

    const requestId = randomUUID();
    const requestedAt = new Date().toISOString();
    await admin.from("meta_ads_sync_state").upsert(
      {
        account_id: ctx.accountId,
        ad_account_id: adAccountId,
        status: "pending",
        claimed_at: null,
        claimed_by: null,
        attempts: 0,
        sync_from: range?.from ?? null,
        sync_to: range?.to ?? null,
        refresh_request_id: requestId,
        refresh_requested_at: requestedAt,
        refresh_from: range?.from ?? null,
        refresh_to: range?.to ?? null,
        last_manual_at: requestedAt,
        next_run_at: requestedAt,
        updated_at: requestedAt,
      },
      { onConflict: "account_id,ad_account_id" },
    );
    if (isTodayRange) nudgeWorkerForToday(admin);
    return NextResponse.json({
      ok: true, queued: true,
      request_id: requestId, requested_at: requestedAt,
      from: range?.from ?? null, to: range?.to ?? null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
