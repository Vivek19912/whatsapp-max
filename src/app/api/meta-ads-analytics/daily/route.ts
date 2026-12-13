// GET /api/meta-ads-analytics/daily?ad_account=&from=&to=&campaign=
// Owner-only. Daily rows for charts (Meta-computed per-day grain).
import { NextResponse } from "next/server";

import {
  errorResponse,
  requireOwnerContext,
  validatedAdAccountId,
  validatedRange,
} from "@/lib/meta-ads-analytics/api-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const ctx = await requireOwnerContext();
    const url = new URL(request.url);
    const adAccountId = validatedAdAccountId(url.searchParams.get("ad_account"));
    const range = validatedRange(url.searchParams.get("from"), url.searchParams.get("to"));
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    if (!range) return NextResponse.json({ error: "Invalid date range." }, { status: 400 });
    const rawCampaign = (url.searchParams.get("campaign") ?? "").trim();
    const campaign = rawCampaign && /^(\d{5,30})$/.test(rawCampaign) ? rawCampaign : null;

    const { data, error } = await ctx.supabase.rpc("get_meta_ads_daily", {
      p_ad_account_id: adAccountId,
      p_from: range.from,
      p_to: range.to,
      p_campaign_id: campaign,
    });
    if (error) throw error;
    return NextResponse.json(
      { days: data ?? [] },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
