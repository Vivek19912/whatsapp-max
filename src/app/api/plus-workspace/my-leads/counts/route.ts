import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";

export const dynamic = "force-dynamic";

export interface MyLeadsCounts {
  new_total: number;
  followup_total: number;
  not_connected_total: number;
  new_callable: number;
  followup_callable: number;
  not_connected_callable: number;
}

/**
 * GET /api/plus-workspace/my-leads/counts — category totals + callable.
 * Server-derived auth/scope only; no lead rows cross the wire.
 */
export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) {
      return NextResponse.json({ error: "Workspace Plus is not enabled for this user." }, { status: 403 });
    }
    const { data, error } = await ctx.supabase.rpc("get_plus_my_leads_counts");
    if (error) throw error;
    const row = (Array.isArray(data) ? data[0] : null) as {
      new_total?: number | string | null;
      followup_total?: number | string | null;
      not_connected_total?: number | string | null;
      new_callable?: number | string | null;
      followup_callable?: number | string | null;
      not_connected_callable?: number | string | null;
    } | null;
    const counts: MyLeadsCounts = {
      new_total: Number(row?.new_total ?? 0) || 0,
      followup_total: Number(row?.followup_total ?? 0) || 0,
      not_connected_total: Number(row?.not_connected_total ?? 0) || 0,
      new_callable: Number(row?.new_callable ?? 0) || 0,
      followup_callable: Number(row?.followup_callable ?? 0) || 0,
      not_connected_callable: Number(row?.not_connected_callable ?? 0) || 0,
    };
    return NextResponse.json({ counts });
  } catch (err) {
    return toErrorResponse(err);
  }
}
