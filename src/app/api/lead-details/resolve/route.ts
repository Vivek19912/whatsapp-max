import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { canAccessLeadDetailNotification } from "@/lib/lead-assignment/detail-link";

/**
 * POST /api/lead-details/resolve — batch-resolve Inbox lead-details
 * buttons. Body: { wamids: string[] } (max 100). Returns only
 * { links: { [wamid]: "/dashboard/lead-details/<notificationId>" } }
 * for rows the CALLER is authorized to open (same rules as the
 * internal page), scoped to the caller's account. Never returns
 * tokens, snapshots, or phone numbers; missing/unauthorized/
 * inline rows are simply absent from the map.
 */

const MAX_BATCH = 100;

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    }
    const raw = body.wamids;
    if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || v.trim() === "")) {
      return NextResponse.json(
        { error: "wamids must be an array of WhatsApp message IDs." },
        { status: 400 },
      );
    }
    if (raw.length > MAX_BATCH) {
      return NextResponse.json(
        { error: `At most ${MAX_BATCH} message IDs per request.` },
        { status: 400 },
      );
    }
    const wamids = [...new Set(raw.map((v) => v.trim()))];
    if (wamids.length === 0) {
      return NextResponse.json({ links: {} });
    }

    const db = supabaseAdmin();
    const { data, error } = await db
      .from("lead_assignment_notifications")
      .select("id, account_id, assignee_id, flow_id, flow_run_id, sent_message_id")
      .eq("account_id", ctx.accountId)
      .in("sent_message_id", wamids)
      .not("detail_token_hash", "is", null)
      .not("lead_details_structured", "is", null);
    if (error) throw error;

    const links: Record<string, string> = {};
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const wamid = row.sent_message_id as string | null;
      if (!wamid) continue;
      const allowed = await canAccessLeadDetailNotification(
        db,
        row as {
          account_id: string;
          assignee_id: string | null;
          flow_id: string | null;
          flow_run_id: string | null;
        },
        { userId: ctx.userId, role: ctx.role },
      );
      if (allowed) {
        links[wamid] = `/dashboard/lead-details/${row.id as string}`;
      }
    }
    return NextResponse.json({ links });
  } catch (err) {
    return toErrorResponse(err);
  }
}
