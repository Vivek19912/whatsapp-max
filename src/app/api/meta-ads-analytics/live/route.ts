// POST /api/meta-ads-analytics/live
// Body: { ad_account_id }. Owner-only near-real-time TODAY refresh.
//
// Today-only by construction: the server derives the account-local today
// from the connection timezone (the client range is never trusted), so
// this endpoint can never fetch historical scopes. It reuses the exact
// worker pipeline (pending job → atomic claim → syncAdAccount → fenced
// publish + coverage) and then NUDGES the worker inline (fire-and-forget)
// so the fetch starts immediately instead of waiting for the cron tick.
// Response returns as soon as the job is queued; the dashboard polls
// sync-status and swaps data in only after the publish lands.
//
// Dedupe / safety (all server-side, across every tab and user):
//   - a fresh running claim is watched, never overwritten;
//   - an existing pending job (today or another scope) is reused, never
//     rewritten — historical backfill jobs are never interrupted;
//   - a success younger than META_ADS_LIVE_MIN_REFETCH_MS is a no-op;
//   - failed backoff (next_run_at in the future) is respected — no queue;
//   - the atomic claim itself prevents overlapping Meta fetches for the
//     same (account, ad account); rate limits/backoff stay in the worker.
// Never writes metrics itself; failures preserve previously published data.
import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { validatedAdAccountId } from "@/lib/meta-ads-analytics/api-auth";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import {
  freshnessTodayKey,
  META_ADS_LIVE_MIN_REFETCH_MS,
  parseFetchMs,
} from "@/lib/meta-ads-analytics/freshness";
import { runDueSyncs } from "@/lib/meta-ads-analytics/sync";

export const dynamic = "force-dynamic";

/** Start due worker runs now (fire-and-forget; the claim stays atomic). */
function nudgeWorker(db: ReturnType<typeof supabaseAdmin>) {
  try {
    const config = metaAdsAnalyticsConfig();
    if (!config) return;
    void runDueSyncs({ db, config, claimedBy: "live", limit: 5 }).catch(() => {});
  } catch {
    // Queued job still runs on the regular worker tick.
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown } | null;
    const adAccountId = validatedAdAccountId(body?.ad_account_id ?? null);
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });

    const admin = supabaseAdmin();
    const { data: conn } = await admin
      .from("meta_ads_account_connections")
      .select("status,timezone")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const connRow = conn as { status?: string; timezone?: string | null } | null;
    if (!connRow) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });
    if (connRow.status === "revoked") {
      return NextResponse.json({ error: "This ad account was disconnected. Reconnect to resume syncing." }, { status: 409 });
    }

    const today = freshnessTodayKey(connRow.timezone || "UTC");
    const nowMs = Date.now();

    const { data: state } = await admin
      .from("meta_ads_sync_state")
      .select("status,claimed_at,sync_from,sync_to,updated_at,last_success_at,next_run_at,refresh_request_id,refresh_requested_at")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const st = (state ?? null) as {
      status?: string | null; claimed_at?: string | null;
      sync_from?: string | null; sync_to?: string | null; updated_at?: string | null;
      last_success_at?: string | null; next_run_at?: string | null;
      refresh_request_id?: string | null; refresh_requested_at?: string | null;
    } | null;

    const freshClaim = !!st && st.status === "running" && !!st.claimed_at
      && nowMs - Date.parse(st.claimed_at) < 10 * 60_000;
    if (freshClaim) {
      // A fetch is already in flight (cron, manual refresh, or another
      // tab/user): watch it, never start a second one.
      return NextResponse.json({
        ok: true, fresh: false, queued: true, pending: true, running: true,
        request_id: st?.refresh_request_id ?? null,
        requested_at: st?.refresh_requested_at ?? st?.updated_at ?? null,
      }, { status: 202 });
    }

    if (!!st && st.status === "pending" && st.claimed_at == null) {
      // A job is already queued: reuse it untouched (today scope or a
      // historical backfill span — neither is ever rewritten here) and
      // make sure a worker picks it up right away.
      nudgeWorker(admin);
      const sameScope = st.sync_from === today && st.sync_to === today;
      return NextResponse.json({
        ok: true, fresh: false, queued: true, pending: true, running: false,
        deferred: !sameScope,
        request_id: st.refresh_request_id ?? null,
        requested_at: st.refresh_requested_at ?? st.updated_at ?? null,
      }, { status: 202 });
    }

    if (!!st && st.status === "failed") {
      const nextMs = parseFetchMs(st.next_run_at ?? null);
      if (nextMs != null && nextMs > nowMs) {
        // Bounded backoff has not elapsed: no queue, no Meta call. The
        // next 60s tick retries once the backoff window passes.
        return NextResponse.json({
          ok: true, fresh: false, queued: false, pending: false, backoff: true,
          next_run_at: st.next_run_at ?? null,
          message: "Synchronization is backing off after a failure; retrying shortly.",
        });
      }
    }

    const lastSuccessMs = parseFetchMs(st?.last_success_at ?? null);
    if (lastSuccessMs != null && nowMs - lastSuccessMs < META_ADS_LIVE_MIN_REFETCH_MS) {
      // Fresh-enough publish from any tab/user/cron seconds ago: dedupe.
      return NextResponse.json({
        ok: true, fresh: true, queued: false, pending: false,
        last_success_at: st?.last_success_at ?? null,
      });
    }

    const requestId = randomUUID();
    const requestedAt = new Date(nowMs).toISOString();
    await admin.from("meta_ads_sync_state").upsert(
      {
        account_id: ctx.accountId,
        ad_account_id: adAccountId,
        status: "pending",
        claimed_at: null,
        claimed_by: null,
        attempts: 0,
        sync_from: today,
        sync_to: today,
        refresh_request_id: requestId,
        refresh_requested_at: requestedAt,
        refresh_from: today,
        refresh_to: today,
        last_manual_at: requestedAt,
        next_run_at: requestedAt,
        updated_at: requestedAt,
      },
      { onConflict: "account_id,ad_account_id" },
    );
    // Initiate the fetch immediately — do not wait for the cron worker.
    nudgeWorker(admin);
    return NextResponse.json({
      ok: true, fresh: false, queued: true, pending: true, running: false,
      request_id: requestId, requested_at: requestedAt, from: today, to: today,
    }, { status: 202 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
