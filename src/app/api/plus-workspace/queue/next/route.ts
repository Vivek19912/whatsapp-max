import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";
import { loadPlusQueueSettings, orderPlusCandidates, type PlusCandidate } from "@/lib/plus-workspace/queue";
import { fetchPlusOriginalLead } from "@/lib/plus-workspace/lead-info";

export const dynamic = "force-dynamic";

// POST /api/plus-workspace/queue/next — Start Calling: reserve next eligible lead
// Uses indexed RPC filtering BEFORE limiting (no 200-row starvation).
// No early window: follow-up eligible only when scheduled time has arrived.
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Viewers cannot call." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role))
      return NextResponse.json({ error: "Plus Workspace is not enabled for this user." }, { status: 403 });

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const filterFlowId = typeof body.flow_id === "string" && body.flow_id.trim() !== "" ? body.flow_id.trim() : null;

    const settings = await loadPlusQueueSettings(ctx.supabase, ctx.accountId);
    const elig = settings.historical_eligibility;
    const nowMs = Date.now();

    // auto_future=false with no explicit historical scope => empty by design
    if (elig.auto_future === false && !elig.include_all && !elig.since && !(elig.flow_ids && elig.flow_ids.length > 0)) {
      return NextResponse.json({ lead: null, message: "No leads available for calling right now." });
    }

    let flowIds: string[] | null = null;
    if (filterFlowId) {
      const { data: f } = await ctx.supabase.from("flows").select("id").eq("id", filterFlowId).eq("account_id", ctx.accountId).maybeSingle();
      if (!f) return NextResponse.json({ error: "Table not found." }, { status: 404 });
      flowIds = [filterFlowId];
    } else if (elig.flow_ids && elig.flow_ids.length > 0) {
      flowIds = elig.flow_ids;
    }

    let restricted = false;
    if (ctx.role === "agent") {
      const { resolveWorkspaceVisibility } = await import("@/lib/inbox/assignment-access");
      const vis = await resolveWorkspaceVisibility(ctx.supabase, ctx.accountId, ctx.userId, "agent");
      restricted = vis.restricted;
    }

    // Activated-at stable cutoff (never moves on general settings edits)
    let activatedAt = settings.activated_at;
    if (!activatedAt) {
      // First run: establish activation now so only future leads queue by default.
      activatedAt = new Date().toISOString();
      await ctx.supabase
        .from("plus_workspace_settings")
        .upsert({ account_id: ctx.accountId, activated_at: activatedAt }, { onConflict: "account_id" });
    }

    const { data: rows, error: rpcErr } = await ctx.supabase.rpc("get_plus_queue_candidates", {
      p_flow_ids: flowIds,
      p_since: elig.since,
      p_include_all: elig.include_all === true,
      p_activated_at: activatedAt,
      p_restricted: restricted,
      p_priority: settings.calling_priority,
      p_limit: 100,
    });
    if (rpcErr) throw rpcErr;
    const rpcRows = ((rows ?? []) as Array<{
      run_id: string; flow_id: string; started_at: string;
      stage: string | null; next_followup_at: string | null;
      has_disposition: boolean; last_outcome: string | null;
    }>);

    const candidates: PlusCandidate[] = rpcRows.map((r) => ({
      run_id: r.run_id,
      flow_id: r.flow_id,
      started_at: r.started_at,
      stage: r.stage,
      next_followup_at: r.next_followup_at,
      last_outcome: r.last_outcome,
      has_disposition: r.has_disposition,
    }));

    const ordered = orderPlusCandidates(candidates, settings.calling_priority, nowMs);
    if (ordered.length === 0) {
      return NextResponse.json({ lead: null, message: "No leads available for calling right now." });
    }

    // Try to claim in priority order; continue past concurrency conflicts (up to 100, not 20)
    for (const cand of ordered) {
      const { data: claimed } = await ctx.supabase.rpc("claim_plus_lead", {
        p_flow_run_id: cand.run_id,
        p_ttl_seconds: 600,
      });
      const claimRows = (claimed ?? []) as Array<{ reservation_id: string; expires_at: string }>;
      const claim = Array.isArray(claimed) ? claimRows[0] : (claimed as unknown as { reservation_id?: string } | null);
      // claim_plus_lead returns table; supabase-js returns array. Handle both.
      const resId = Array.isArray(claimRows) && claimRows.length > 0 ? claimRows[0].reservation_id : null;
      if (resId) {
        const lead = await fetchPlusOriginalLead(ctx.supabase, ctx.accountId, cand.run_id);
        if (!lead) continue;
        return NextResponse.json({
          lead,
          plus_state: {
            stage: cand.stage ?? "in_progress",
            next_followup_at: cand.next_followup_at ?? null,
            has_disposition: cand.has_disposition,
          },
          reservation_id: resId,
          reservation_expires_in_seconds: 600,
        });
      }
      void claim;
    }
    return NextResponse.json({ lead: null, message: "No leads available for calling right now." });
  } catch (err) {
    return toErrorResponse(err);
  }
}
