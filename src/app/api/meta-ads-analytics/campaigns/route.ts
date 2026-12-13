// GET /api/meta-ads-analytics/campaigns?ad_account=&from=&to=&search=&sort=&dir=&page=&page_size=&visibility=
// Owner-only. Server-side search/sort/pagination + inventory visibility
// (all/active/paused/activity). Visibility allowlist enforced here and in the RPC.
import { NextResponse } from "next/server";

import {
  errorResponse,
  requireOwnerContext,
  validatedAdAccountId,
  validatedRange,
} from "@/lib/meta-ads-analytics/api-auth";

export const dynamic = "force-dynamic";

const VISIBILITIES = ["all", "active", "paused", "activity"] as const;
export type CampaignVisibility = (typeof VISIBILITIES)[number];

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function GET(request: Request) {
  try {
    const ctx = await requireOwnerContext();
    const url = new URL(request.url);
    const adAccountId = validatedAdAccountId(url.searchParams.get("ad_account"));
    const range = validatedRange(url.searchParams.get("from"), url.searchParams.get("to"));
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    if (!range) return NextResponse.json({ error: "Invalid date range." }, { status: 400 });

    const search = (url.searchParams.get("search") ?? "").trim().slice(0, 100) || null;
    const sort = (url.searchParams.get("sort") ?? "spend").trim();
    const dir = (url.searchParams.get("dir") ?? "desc").trim();
    const page = clampInt(url.searchParams.get("page"), 1, 1, 10000);
    const page_size = clampInt(url.searchParams.get("page_size"), 25, 1, 100);
    const rawVis = (url.searchParams.get("visibility") ?? "all").trim().toLowerCase();
    const visibility: CampaignVisibility = (VISIBILITIES as readonly string[]).includes(rawVis)
      ? (rawVis as CampaignVisibility)
      : "all";

    const [{ data, error }, { data: countData, error: countError }] = await Promise.all([
      ctx.supabase.rpc("get_meta_ads_campaigns", {
        p_ad_account_id: adAccountId,
        p_from: range.from,
        p_to: range.to,
        p_search: search,
        p_sort: sort,
        p_dir: dir,
        p_page: page,
        p_page_size: page_size,
        p_visibility: visibility,
      }),
      ctx.supabase.rpc("get_meta_ads_campaigns_count", {
        p_ad_account_id: adAccountId,
        p_from: range.from,
        p_to: range.to,
        p_search: search,
        p_visibility: visibility,
      }),
    ]);
    if (error) throw error;
    if (countError) throw countError;
    const rows = ((data ?? []) as Array<Record<string, unknown>>);
    // Filtered total from the dedicated count RPC: stays correct even when
    // the requested page OFFSET yields zero rows (out-of-range after data
    // changes). Never infer the total from the page payload alone.
    const total = Number(countData ?? 0) || 0;
    return NextResponse.json(
      { campaigns: rows, total, page, page_size },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
