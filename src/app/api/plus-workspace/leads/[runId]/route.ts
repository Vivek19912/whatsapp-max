import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";
import { fetchPlusOriginalLead } from "@/lib/plus-workspace/lead-info";

export const dynamic = "force-dynamic";

// GET /api/plus-workspace/leads/[runId] — original lead + plus state + active form
export async function GET(_request: Request, context: { params: Promise<{ runId: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) return NextResponse.json({ error: "Plus Workspace is not enabled." }, { status: 403 });
    const { runId } = await context.params;
    const lead = await fetchPlusOriginalLead(ctx.supabase, ctx.accountId, runId);
    if (!lead) return NextResponse.json({ error: "Lead not found." }, { status: 404 });

    // Agent isolation: restricted agents only see own assigned runs
    if (ctx.role === "agent") {
      const { resolveWorkspaceVisibility } = await import("@/lib/inbox/assignment-access");
      const { restricted } = await resolveWorkspaceVisibility(ctx.supabase, ctx.accountId, ctx.userId, "agent");
      if (restricted) {
        const { isRunOwnedByUser } = await import("@/lib/flows/workspace-ownership");
        const owned = await isRunOwnedByUser(ctx.supabase, { accountId: ctx.accountId, flowId: lead.flow_id, runId, userId: ctx.userId });
        // Also allow if caller holds active reservation
        const { data: resv } = await ctx.supabase
          .from("plus_workspace_reservations")
          .select("id")
          .eq("account_id", ctx.accountId)
          .eq("flow_run_id", runId)
          .eq("agent_user_id", ctx.userId)
          .eq("status", "active")
          .maybeSingle();
        if (!owned && !resv) return NextResponse.json({ error: "Lead not found." }, { status: 404 });
      }
    }

    const { data: state } = await ctx.supabase
      .from("plus_workspace_lead_state")
      .select("stage, unsuccessful_attempts, next_followup_at")
      .eq("account_id", ctx.accountId)
      .eq("flow_run_id", runId)
      .maybeSingle();
    const { data: countRows } = await ctx.supabase
      .from("plus_workspace_dispositions")
      .select("id")
      .eq("account_id", ctx.accountId)
      .eq("flow_run_id", runId);
    // Effective published form: campaign override else default
    const { data: forms } = await ctx.supabase
      .from("plus_workspace_forms")
      .select("id, flow_id")
      .eq("account_id", ctx.accountId)
      .eq("status", "published");
    const list = (forms ?? []) as Array<{ id: string; flow_id: string | null }>;
    const effectiveId = list.find((f) => f.flow_id === lead.flow_id)?.id ?? list.find((f) => f.flow_id === null)?.id ?? null;
    let fields: unknown[] = [];
    let version: unknown = null;
    if (effectiveId) {
      const { data: frows } = await ctx.supabase
        .from("plus_workspace_form_fields")
        .select("field_key, label, field_type, required, placeholder, description, position, options, visibility")
        .eq("account_id", ctx.accountId)
        .eq("form_id", effectiveId)
        .eq("archived", false)
        .order("position", { ascending: true });
      fields = (frows ?? []) as unknown[];
      const { data: vrows } = await ctx.supabase
        .from("plus_workspace_form_versions")
        .select("id, version_number")
        .eq("account_id", ctx.accountId)
        .eq("form_id", effectiveId)
        .order("version_number", { ascending: false })
        .limit(1);
      version = ((vrows ?? []) as unknown[])[0] ?? null;
    }
    return NextResponse.json({
      lead,
      plus_state: state ?? { stage: "in_progress", unsuccessful_attempts: 0, next_followup_at: null },
      dispositions_count: (countRows ?? []).length,
      form: { form_id: effectiveId, fields, version },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
