// POST /api/meta-ads-analytics/refresh
// Body: { ad_account_id, from?, to? }. Owner-only manual refresh with
// cooldown + duplicate prevention. Enqueues a job; the worker performs
// it. Never blocks on a live Meta call. Optional explicit date range
// syncs exactly that range (validated, bounded); otherwise the default
// trailing window applies.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { META_ADS_MAX_RANGE_DAYS } from "@/lib/meta-ads-analytics/limits";
import { evaluateRefresh } from "@/lib/meta-ads-analytics/refresh-policy";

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
      .select("status")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const row = conn as { status?: string } | null;
    if (!row) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });
    if (row.status === "revoked") {
      return NextResponse.json({ error: "This ad account was disconnected. Reconnect to resume syncing." }, { status: 409 });
    }

    const { data: state } = await admin
      .from("meta_ads_sync_state")
      .select("status,claimed_at,last_success_at")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    const decision = evaluateRefresh(
      (state ?? null) as { status?: string | null; claimed_at?: string | null; last_success_at?: string | null } | null,
      Date.now(),
    );
    if (decision.action === "running") {
      return NextResponse.json({ ok: false, pending: true, message: decision.message }, { status: 202 });
    }
    if (decision.action === "cooldown") {
      return NextResponse.json({ ok: false, cooldown: true, retryInSec: decision.retryInSec, message: decision.message }, { status: 429 });
    }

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
        last_manual_at: new Date().toISOString(),
        next_run_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "account_id,ad_account_id" },
    );
    return NextResponse.json({ ok: true, queued: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
