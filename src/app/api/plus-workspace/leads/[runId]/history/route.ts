import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";

export const dynamic = "force-dynamic";

// GET /api/plus-workspace/leads/[runId]/history — latest 100, newest first (no pagination)
export async function GET(_request: Request, context: { params: Promise<{ runId: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) return NextResponse.json({ error: "Plus Workspace is not enabled." }, { status: 403 });
    const { runId } = await context.params;
    // Verify run belongs to account
    const { data: run } = await ctx.supabase
      .from("flow_runs")
      .select("id, flow_id")
      .eq("id", runId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!run) return NextResponse.json({ error: "Lead not found." }, { status: 404 });

    const { data: rows, error } = await ctx.supabase
      .from("plus_workspace_dispositions")
      .select("id, outcome, reason, other_reason, stage, followup_at, answers, answers_snapshot, form_version_id, call_duration_seconds, agent_user_id, created_at")
      .eq("account_id", ctx.accountId)
      .eq("flow_run_id", runId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    const agentIds = [...new Set(((rows ?? []) as Array<{ agent_user_id: string | null }>).map((r) => r.agent_user_id).filter(Boolean))] as string[];
    const names: Record<string, string> = {};
    if (agentIds.length > 0) {
      const { data: profiles } = await ctx.supabase.from("profiles").select("user_id, full_name").in("user_id", agentIds);
      for (const p of ((profiles ?? []) as Array<{ user_id: string; full_name: string | null }>)) {
        names[p.user_id] = p.full_name ?? "Agent";
      }
    }
    return NextResponse.json({
      history: ((rows ?? []) as Array<Record<string, unknown>>).map((r, idx, arr) => ({
        ...r,
        call_number: arr.length - idx,
        agent_name: typeof r.agent_user_id === "string" ? (names[r.agent_user_id as string] ?? "Agent") : "Agent",
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
