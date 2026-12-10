import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";
import { validatePlusDisposition } from "@/lib/plus-workspace/validation";
import { normalizePlusFollowupRules } from "@/lib/plus-workspace/constants";

export const dynamic = "force-dynamic";

// POST /api/plus-workspace/dispositions — atomic submit via SECURITY DEFINER txn
// Body: { flow_run_id, reservation_id, outcome, reason?, other_reason?, stage, followup_at?, answers?, idempotency_key, dial_request_id?, call_duration_seconds? }
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Viewers cannot submit." }, { status: 403 });
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) return NextResponse.json({ error: "Plus Workspace is not enabled." }, { status: 403 });

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    const runId = typeof body.flow_run_id === "string" ? body.flow_run_id : "";
    const reservationId = typeof body.reservation_id === "string" ? body.reservation_id : "";
    if (!runId) return NextResponse.json({ error: "flow_run_id is required." }, { status: 400 });
    if (!reservationId) return NextResponse.json({ error: "reservation_id is required. Click Start Calling again." }, { status: 409 });

    const { data: run } = await ctx.supabase
      .from("flow_runs")
      .select("id, flow_id")
      .eq("id", runId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!run) return NextResponse.json({ error: "Lead not found." }, { status: 404 });
    const typed = run as { flow_id: string };

    const { data: settings } = await ctx.supabase
      .from("plus_workspace_settings")
      .select("followup_rules")
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    const rules = normalizePlusFollowupRules((settings as { followup_rules?: unknown } | null)?.followup_rules);

    let fields: Array<{ field_key: string; label: string; field_type: string; required: boolean; options?: string[] | null; visibility?: { field?: string; equals?: string } | null }> = [];
    let formVersionId: string | null = null;
    if (body.outcome === "connected") {
      const { data: forms } = await ctx.supabase
        .from("plus_workspace_forms")
        .select("id, flow_id")
        .eq("account_id", ctx.accountId)
        .eq("status", "published");
      const list = (forms ?? []) as Array<{ id: string; flow_id: string | null }>;
      const effId = list.find((f) => f.flow_id === typed.flow_id)?.id ?? list.find((f) => f.flow_id === null)?.id ?? null;
      if (effId) {
        const { data: frows } = await ctx.supabase
          .from("plus_workspace_form_fields")
          .select("field_key, label, field_type, required, options, visibility")
          .eq("account_id", ctx.accountId)
          .eq("form_id", effId)
          .eq("archived", false)
          .order("position", { ascending: true });
        fields = (frows ?? []) as typeof fields;
        const { data: vrows } = await ctx.supabase
          .from("plus_workspace_form_versions")
          .select("id")
          .eq("account_id", ctx.accountId)
          .eq("form_id", effId)
          .order("version_number", { ascending: false })
          .limit(1);
        formVersionId = (((vrows ?? []) as Array<{ id: string }>)[0]?.id ?? null) as string | null;
      }
    }

    const v = validatePlusDisposition({
      outcome: body.outcome,
      reason: body.reason,
      other_reason: body.other_reason,
      stage: body.stage,
      followup_at: body.followup_at,
      answers: body.answers,
      fields,
      rules,
    });
    if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });

    const idem = typeof body.idempotency_key === "string" && body.idempotency_key.trim() !== ""
      ? body.idempotency_key.trim().slice(0, 128)
      : `plus:${ctx.userId}:${runId}:${Date.now()}:${randomUUID().slice(0, 8)}`;

    const answers = ((body.answers ?? {}) as Record<string, unknown>);
    const snapshot = fields
      .filter((f) => {
        if (f.visibility?.field) {
          const dep = answers[f.visibility.field];
          if (String(dep ?? "") !== String(f.visibility.equals ?? "")) return false;
        }
        return true;
      })
      .map((f) => ({ key: f.field_key, label: f.label, type: f.field_type, value: (answers[f.field_key] ?? null) as unknown }));

    const outcome = body.outcome as "connected" | "not_connected";
    const reason = outcome === "not_connected" && typeof body.reason === "string" ? body.reason : null;
    const otherReason = outcome === "not_connected" && reason === "Other Reason" && typeof body.other_reason === "string" ? body.other_reason.trim() : null;

    // Single-transaction submit (all-or-nothing). Idempotent on key even after reservation completed.
    const { data: dispId, error: txnErr } = await ctx.supabase.rpc("submit_plus_disposition", {
      p_flow_run_id: runId,
      p_outcome: outcome,
      p_reason: reason,
      p_other_reason: otherReason,
      p_stage: v.stage,
      p_followup_at: v.followupAt,
      p_answers: answers,
      p_snapshot: snapshot,
      p_form_version_id: formVersionId,
      p_idempotency_key: idem,
      p_reservation_id: reservationId,
      p_call_duration: typeof body.call_duration_seconds === "number" ? Math.trunc(body.call_duration_seconds as number) : null,
      p_dial_request_id: typeof body.dial_request_id === "string" ? body.dial_request_id : null,
    });
    if (txnErr) {
      const msg = (txnErr as { message?: string }).message ?? "";
      if (msg.includes("conflicting idempotency")) return NextResponse.json({ error: "This submission conflicts with a previous one for this key." }, { status: 409 });
      if (msg.includes("no active session")) return NextResponse.json({ error: "Calling session expired. Click Start Calling again." }, { status: 409 });
      if (msg.includes("lead not found")) return NextResponse.json({ error: "Lead not found." }, { status: 404 });
      throw txnErr;
    }

    return NextResponse.json({ disposition_id: dispId, stage: v.stage, followup_at: v.followupAt }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
