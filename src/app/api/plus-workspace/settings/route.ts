import { NextResponse } from "next/server";
import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import {
  normalizePlusPriority,
  normalizePlusFollowupRules,
  normalizePlusEligibility,
} from "@/lib/plus-workspace/constants";

export const dynamic = "force-dynamic";

// GET /api/plus-workspace/settings — account settings (member read)
export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const { data, error } = await ctx.supabase
      .from("plus_workspace_settings")
      .select("calling_priority, followup_rules, historical_eligibility, reminder_settings, activated_at")
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      return NextResponse.json({
        settings: {
          calling_priority: ["overdue", "due", "new", "retry"],
          followup_rules: { in_progress_required: true, converted_required: false, lost_required: false },
          historical_eligibility: { flow_ids: null, since: null, include_all: false, auto_future: true },
          reminder_settings: { enabled: false, deferred: true },
          activated_at: null,
        },
      });
    }
    return NextResponse.json({ settings: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// PUT /api/plus-workspace/settings — admin+ only
export async function PUT(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    const patch: Record<string, unknown> = {};
    if (body.calling_priority !== undefined) {
      patch.calling_priority = normalizePlusPriority(body.calling_priority);
    }
    if (body.followup_rules !== undefined) {
      patch.followup_rules = normalizePlusFollowupRules(body.followup_rules);
    }
    if (body.historical_eligibility !== undefined) {
      const e = normalizePlusEligibility(body.historical_eligibility);
      // Validate flow_ids belong to account when provided
      if (e.flow_ids) {
        const { data: flows } = await ctx.supabase
          .from("flows")
          .select("id")
          .eq("account_id", ctx.accountId)
          .in("id", e.flow_ids);
        const valid = new Set(((flows ?? []) as Array<{ id: string }>).map((f) => f.id));
        const filtered = e.flow_ids.filter((id) => valid.has(id));
        e.flow_ids = filtered.length > 0 ? filtered : null;
      }
      if (e.since) {
        const ms = Date.parse(e.since);
        if (Number.isNaN(ms)) return NextResponse.json({ error: "since must be a valid datetime." }, { status: 400 });
        e.since = new Date(ms).toISOString();
      }
      patch.historical_eligibility = e;
    }
    if (body.reminder_settings !== undefined) {
      // Phase 1: reminders are deferred (scheduling works, agent notifications not wired).
      // Accept but force disabled to avoid a non-functional setting.
      patch.reminder_settings = { enabled: false, deferred: true };
    }
    if (Object.keys(patch).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    // activated_at is stable: set once on insert, never overwritten by general edits.
    const { data: existing } = await ctx.supabase
      .from("plus_workspace_settings")
      .select("activated_at")
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    const activatedAt =
      (existing as { activated_at?: string } | null)?.activated_at ?? new Date().toISOString();
    const { data, error } = await ctx.supabase
      .from("plus_workspace_settings")
      .upsert({ account_id: ctx.accountId, updated_by: ctx.userId, activated_at: activatedAt, ...patch }, { onConflict: "account_id" })
      .select("calling_priority, followup_rules, historical_eligibility, reminder_settings, activated_at")
      .maybeSingle();
    if (error) throw error;
    return NextResponse.json({ settings: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
