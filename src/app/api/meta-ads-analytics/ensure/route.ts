// POST /api/meta-ads-analytics/ensure
// Body: { ad_account_id, from, to }. Owner-only on-demand coverage check.
//
// Never touches Meta directly and never publishes anything. It reads the
// exact per-day coverage ledger and, ONLY when days are missing, enqueues
// precisely the missing span as a one-shot worker job (picked up by the
// regular 5-minute worker — the same code path as manual refresh).
// Idempotent per scope: a fresh running claim or an identical pending job
// is reused, never rewritten (dedupe). A bounded manual refresh still
// exists for explicit user-initiated syncs.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { validatedAdAccountId, validatedRange } from "@/lib/meta-ads-analytics/api-auth";

export const dynamic = "force-dynamic";

interface CoverageRow {
  covered?: boolean | null;
  missing_from?: string | null;
  missing_to?: string | null;
  missing_days?: number | null;
  last_synced_at?: string | null;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown; from?: unknown; to?: unknown } | null;
    const url = new URL(request.url);
    const rawAct = typeof body?.ad_account_id === "string" ? body.ad_account_id : url.searchParams.get("ad_account");
    const adAccountId = validatedAdAccountId(typeof rawAct === "string" ? rawAct : null);
    const range = validatedRange(
      typeof body?.from === "string" ? body.from : url.searchParams.get("from"),
      typeof body?.to === "string" ? body.to : url.searchParams.get("to"),
    );
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    if (!range) return NextResponse.json({ error: "Invalid date range." }, { status: 400 });

    const { data: covData, error: covError } = await ctx.supabase.rpc("get_meta_ads_coverage", {
      p_ad_account_id: adAccountId,
      p_from: range.from,
      p_to: range.to,
    });
    if (covError) throw covError;
    const cov = (Array.isArray(covData) ? covData[0] : null) as CoverageRow | null;
    if (cov?.covered) {
      return NextResponse.json({ covered: true, queued: false, last_synced_at: cov.last_synced_at ?? null });
    }

    const admin = supabaseAdmin();
    const { data: conn } = await admin
      .from("meta_ads_account_connections")
      .select("status")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const connRow = conn as { status?: string } | null;
    if (!connRow) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });
    if (connRow.status === "revoked") {
      return NextResponse.json({ error: "This ad account was disconnected. Reconnect to resume syncing." }, { status: 409 });
    }

    const missingFrom = cov?.missing_from && /^\d{4}-\d{2}-\d{2}$/.test(cov.missing_from) ? cov.missing_from : range.from;
    const missingTo = cov?.missing_to && /^\d{4}-\d{2}-\d{2}$/.test(cov.missing_to) ? cov.missing_to : range.to;

    const { data: state } = await admin
      .from("meta_ads_sync_state")
      .select("status,claimed_at,claimed_by,sync_from,sync_to,updated_at")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const st = (state ?? null) as {
      status?: string | null; claimed_at?: string | null; claimed_by?: string | null;
      sync_from?: string | null; sync_to?: string | null; updated_at?: string | null;
    } | null;
    const freshClaim = !!st && st.status === "running" && !!st.claimed_at
      && Date.now() - Date.parse(st.claimed_at) < 10 * 60_000;
    if (freshClaim) {
      return NextResponse.json({ covered: false, queued: true, running: true });
    }
    const sameScopePending = !!st && st.status === "pending" && st.claimed_at == null
      && st.sync_from === missingFrom && st.sync_to === missingTo
      && !!st.updated_at && Date.now() - Date.parse(st.updated_at) < 5 * 60_000;
    if (sameScopePending) {
      // Identical scope already queued recently: dedupe, do not rewrite.
      return NextResponse.json({ covered: false, queued: true, running: false });
    }

    await admin.from("meta_ads_sync_state").upsert(
      {
        account_id: ctx.accountId,
        ad_account_id: adAccountId,
        status: "pending",
        claimed_at: null,
        claimed_by: null,
        attempts: 0,
        sync_from: missingFrom,
        sync_to: missingTo,
        next_run_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "account_id,ad_account_id" },
    );
    return NextResponse.json({ covered: false, queued: true, running: false, missing_from: missingFrom, missing_to: missingTo });
  } catch (err) {
    return toErrorResponse(err);
  }
}
