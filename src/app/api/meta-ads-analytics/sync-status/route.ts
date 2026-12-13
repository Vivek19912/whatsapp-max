// GET /api/meta-ads-analytics/sync-status?ad_account=&from=&to=&level=&campaign=
// Owner-only. Freshness + pending state for the header (never live metrics).
// Optional scope pins the exact period-cache coverage check so the UI can
// distinguish a missing cache row from a confirmed zero.
import { NextResponse } from "next/server";

import { errorResponse, requireOwnerContext, validatedAdAccountId, validatedRange } from "@/lib/meta-ads-analytics/api-auth";
import { supabaseAdmin } from "@/lib/flows/admin-client";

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
    return NextResponse.json(
      { account: row, sync: sync ?? null },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
