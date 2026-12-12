import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";

export const dynamic = "force-dynamic";

export interface PlusCampaignStat {
  flowId: string;
  flowName: string | null;
  total: number;
  open: number;
  inProgress: number;
  closed: number;
  /** Leads the calling queue would consider right now (excludes closed + future follow-ups). */
  callable: number;
}

/**
 * GET /api/plus-workspace/campaigns — per-campaign Plus Workspace lead
 * statistics for My Campaigns.
 *
 * All filtering happens inside the SECURITY DEFINER RPC, which derives
 * account, role, feature access, assignment visibility and historical
 * eligibility from auth.uid() — never from client input. Only aggregate
 * counts cross the wire; no lead rows are fetched.
 */
export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) {
      return NextResponse.json({ error: "Plus Workspace is not enabled for this user." }, { status: 403 });
    }
    const { data, error } = await ctx.supabase.rpc("get_plus_campaign_stats");
    if (error) throw error;
    const campaigns: PlusCampaignStat[] = ((data ?? []) as Array<{
      flow_id: string;
      flow_name: string | null;
      total_count: number | string;
      open_count: number | string;
      in_progress_count: number | string;
      closed_count: number | string;
      callable_count: number | string;
    }>).map((r) => ({
      flowId: r.flow_id,
      flowName: r.flow_name,
      total: Number(r.total_count) || 0,
      open: Number(r.open_count) || 0,
      inProgress: Number(r.in_progress_count) || 0,
      closed: Number(r.closed_count) || 0,
      callable: Number(r.callable_count) || 0,
    }));
    return NextResponse.json({ campaigns });
  } catch (err) {
    return toErrorResponse(err);
  }
}
