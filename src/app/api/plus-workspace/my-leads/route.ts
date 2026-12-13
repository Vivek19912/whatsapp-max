import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";
import { normalizeMyLeadsCategory, normalizeMyLeadsFollowupFilter, normalizeMyLeadsPage, normalizeMyLeadsPageSize } from "@/lib/plus-workspace/my-leads";

export const dynamic = "force-dynamic";

export interface MyLeadRow {
  run_id: string;
  flow_id: string;
  flow_name: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  started_at: string;
  stage: string | null;
  next_followup_at: string | null;
  last_outcome: string | null;
}

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/**
 * GET /api/plus-workspace/my-leads?category=new|follow_up|not_connected
 *   &search=&flow_id=&followup=all|overdue|today|upcoming&page=1&page_size=50
 * Server-side search/filter/pagination. Never fetches thousands to client.
 */
export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) {
      return NextResponse.json({ error: "Workspace Plus is not enabled for this user." }, { status: 403 });
    }
    const url = new URL(request.url);
    const rawCategory = url.searchParams.get("category") ?? "";
    // Accept both underscore IDs and hyphen slugs.
    const category = normalizeMyLeadsCategory(rawCategory) ?? (rawCategory === "follow-up" ? "follow_up" : rawCategory === "not-connected" ? "not_connected" : null);
    if (!category) {
      return NextResponse.json({ error: "Invalid category. Use new, follow_up, or not_connected." }, { status: 400 });
    }
    const search = (url.searchParams.get("search") ?? "").trim().slice(0, 100) || null;
    const rawFlow = (url.searchParams.get("flow_id") ?? "").trim();
    const flow_id = rawFlow && isUuid(rawFlow) ? rawFlow : null;
    if (rawFlow && !flow_id) {
      return NextResponse.json({ error: "Invalid campaign." }, { status: 400 });
    }
    const followup = normalizeMyLeadsFollowupFilter(url.searchParams.get("followup") ?? "all");
    const page = normalizeMyLeadsPage(url.searchParams.get("page") ?? "1", 1);
    const page_size = normalizeMyLeadsPageSize(url.searchParams.get("page_size") ?? "50", 50);
    // Viewer IANA timezone for Today/Upcoming calendar-day boundaries.
    // Mirrors existing convention (calls/dashboard/meta): `tz` param, validated, fallback UTC.
    const rawTz = (url.searchParams.get("tz") ?? "UTC").slice(0, 64);
    let timeZone = "UTC";
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: rawTz });
      timeZone = rawTz;
    } catch {
      timeZone = "UTC";
    }

    const [{ data, error }, { data: countData, error: countError }] = await Promise.all([
      ctx.supabase.rpc("get_plus_my_leads", {
        p_category: category,
        p_search: search,
        p_flow_id: flow_id,
        p_followup: followup,
        p_page: page,
        p_page_size: page_size,
        p_timezone: timeZone,
      }),
      ctx.supabase.rpc("get_plus_my_leads_count", {
        p_category: category,
        p_search: search,
        p_flow_id: flow_id,
        p_followup: followup,
        p_timezone: timeZone,
      }),
    ]);
    if (error) throw error;
    if (countError) throw countError;
    const rows = ((data ?? []) as Array<{
      run_id: string;
      flow_id: string;
      flow_name: string | null;
      contact_name: string | null;
      contact_phone: string | null;
      started_at: string;
      stage: string | null;
      next_followup_at: string | null;
      last_outcome: string | null;
      total_count: number | string | null;
    }>);
    // Filtered total from the dedicated count RPC — stays correct even when
    // the requested page OFFSET yields zero rows (out-of-range after
    // dispositions/filtering). Never infer total from the page payload alone.
    const total = Number(countData ?? 0) || 0;
    const leads: MyLeadRow[] = rows.map((r) => ({
      run_id: r.run_id,
      flow_id: r.flow_id,
      flow_name: r.flow_name,
      contact_name: r.contact_name,
      contact_phone: r.contact_phone,
      started_at: r.started_at,
      stage: r.stage,
      next_followup_at: r.next_followup_at,
      last_outcome: r.last_outcome,
    }));
    return NextResponse.json({ leads, total, page, page_size, category, followup });
  } catch (err) {
    return toErrorResponse(err);
  }
}
