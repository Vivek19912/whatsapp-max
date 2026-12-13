// GET /api/meta-ads-analytics/overview?ad_account=&from=&to=&campaign=
// Owner-only. Reads exclusively from the server cache; never Meta.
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

    const { data, error } = await ctx.supabase.rpc("get_meta_ads_overview", {
      p_ad_account_id: adAccountId,
      p_from: range.from,
      p_to: range.to,
      p_campaign_id: campaign,
    });
    if (error) throw error;
    const row = (Array.isArray(data) ? data[0] : null) as Record<string, unknown> | null;
    return NextResponse.json(
      { overview: row ?? null },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
