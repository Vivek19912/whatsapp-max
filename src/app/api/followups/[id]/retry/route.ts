import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { canManageReminder } from "@/lib/followups/ownership";
import { parseRecipientDeliveries } from "@/lib/followups/types";

/**
 * POST /api/followups/[id]/retry — Agent+, creator-owned (admin
 * override). Re-arms a failed (or partially delivered) reminder
 * for immediate send (scheduled_for = now). Only failed
 * RECIPIENTS are re-attempted: recipients already marked sent in
 * `recipient_deliveries` are preserved verbatim and the scheduler
 * skips them, so a partial retry can never duplicate a successful
 * delivery. Fully sent rows are never re-sent from here. The
 * scheduler's atomic claim still guards the actual send.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const { data: existing } = await supabase
      .from("whatsapp_followups")
      .select("id, created_by, status, recipient_deliveries")
      .eq("id", id)
      .eq("account_id", accountId)
      .maybeSingle();
    if (!existing) {
      return NextResponse.json({ error: "Reminder not found." }, { status: 404 });
    }
    // Ownership: only the creator (or an admin) may retry.
    if (!canManageReminder(role, existing as Record<string, unknown>, userId)) {
      return NextResponse.json(
        { error: "Only the reminder creator or an admin can retry it." },
        { status: 403 },
      );
    }
    const existingRow = existing as Record<string, unknown>;
    const deliveries = parseRecipientDeliveries(existingRow.recipient_deliveries);
    const hasFailedRecipient = deliveries?.some((d) => d.status === "failed") ?? false;
    const patch: Record<string, unknown> = {
      status: "scheduled",
      scheduled_for: new Date().toISOString(),
      failure_reason: null,
      failed_at: null,
    };
    if (deliveries && hasFailedRecipient) {
      patch.recipient_deliveries = deliveries.map((d) =>
        d.status === "failed" ? { ...d, status: "pending" as const } : d,
      );
    }
    const { data, error } = await supabase
      .from("whatsapp_followups")
      .update(patch)
      .eq("id", id)
      .eq("account_id", accountId)
      .in("status", ["failed", "partial"])
      .select()
      .single();
    if (error) throw error;
    if (!data) {
      return NextResponse.json(
        { error: "Only failed reminders can be retried." },
        { status: 400 },
      );
    }
    return NextResponse.json({ followup: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
