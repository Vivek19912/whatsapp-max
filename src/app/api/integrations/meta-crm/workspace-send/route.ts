// POST /api/integrations/meta-crm/workspace-send
//
// Explicit first-time Workspace delivery for one lead + event to
// the account's CURRENT dataset. Agent+ (same writers who may
// save the status); agents on Meta tables are additionally
// restricted to their own assigned leads, mirroring the save and
// manual-send paths.
//
// Flow:
//   1. planWorkspaceSend() reads live state (no writes): blocked
//      gates return 400 with the precise reason; an existing Y
//      delivery is reported (never duplicated); a historical sent
//      occurrence elsewhere routes to the audited replay path so
//      the original timestamp/transition is preserved;
//   2. otherwise enqueueFreshWorkspaceEvent() creates exactly one
//      new ledger row for Y (atomic claim RPC — concurrent taps
//      collapse to one row as deduplicated);
//   3. schedule the targeted prompt drain (Meta stays OUTSIDE the
//      request path; the cron remains the fallback).
//
// A missing previous delivery never blocks a first submission.
// The drain transmits via Meta; this route never touches Meta
// itself, so Meta rejections surface afterwards in Event History
// (actual error preserved on the row), never as a fake sent state.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import { isCrmEventName } from "@/lib/meta-crm/lead-quality";
import {
  enqueueFreshWorkspaceEvent,
  planWorkspaceSend,
} from "@/lib/meta-crm/feedback";
import { enqueueReplay } from "@/lib/meta-crm/replays";
import { scheduleCrmDrainSoon, scheduleReplayDrainSoon } from "@/lib/meta-crm/trigger";

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const flowId = typeof body?.flow_id === "string" ? body.flow_id.trim() : "";
    const runId = typeof body?.run_id === "string" ? body.run_id.trim() : "";
    const eventNameRaw =
      typeof body?.event_name === "string" ? body.event_name.trim() : "";
    const displayValue =
      typeof body?.display_value === "string" ? body.display_value : undefined;
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }
    if (!eventNameRaw || !isCrmEventName(eventNameRaw)) {
      return NextResponse.json(
        { error: "Valid event_name is required." },
        { status: 400 },
      );
    }

    // Same tenant + ownership rules as the status save path: the
    // run must belong to this account + flow, and agents on Meta
    // tables may only send for their own assigned leads.
    const { data: kindRow, error: kindErr } = await supabase
      .from("flows")
      .select("kind")
      .eq("id", flowId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (kindErr) throw kindErr;
    if (!kindRow) {
      return NextResponse.json({ error: "Table not found." }, { status: 404 });
    }
    if (role === "agent" && (kindRow as { kind?: string | null }).kind === "meta_lead_ads") {
      const { resolveViewerCaps } = await import("@/lib/inbox/assignment-access");
      const caps = await resolveViewerCaps(supabase, accountId, userId, role);
      if (!caps.canManageAssignments) {
        const owned = await isRunOwnedByUser(supabase, {
          accountId,
          flowId,
          runId,
          userId,
        });
        if (!owned) {
          return NextResponse.json({ error: "Run not found." }, { status: 404 });
        }
      }
    }

    const plan = await planWorkspaceSend(supabase, {
      accountId,
      flowId,
      runId,
      eventName: eventNameRaw,
      displayValue,
    });

    if (plan.kind === "blocked") {
      return NextResponse.json(
        { error: plan.message, reason: plan.reason },
        { status: 400 },
      );
    }

    if (plan.kind === "ledger-exists") {
      // A delivery already tracks this identity for Y — report
      // it honestly instead of creating another row.
      return NextResponse.json({
        ok: true,
        queued: false,
        already: true,
        deliveryStatus: plan.deliveryStatus,
        eventId: plan.eventId,
      });
    }

    if (plan.kind === "replay") {
      // Historical sent occurrence elsewhere: use the audited
      // replay path so the original timestamp/transition is
      // preserved in a separate destination-specific record.
      const outcome = await enqueueReplay(supabaseAdmin(), {
        accountId,
        originalEventId: plan.originalEventId,
        actorUserId: userId,
      });
      if (!outcome.enqueued) {
        return NextResponse.json(
          { ok: false, queued: false, reason: outcome.reason },
          { status: 400 },
        );
      }
      scheduleReplayDrainSoon({ accountId, replayIds: [outcome.replayId] });
      return NextResponse.json({
        ok: true,
        queued: true,
        kind: "replay",
        replayId: outcome.replayId,
        deduplicated: outcome.deduplicated,
      });
    }

    // First-time delivery: exactly one new ledger row for Y.
    const outcome = await enqueueFreshWorkspaceEvent(supabaseAdmin(), {
      accountId,
      flowId,
      runId,
      eventName: plan.eventName,
      displayValue: plan.toQuality,
      actorUserId: userId,
    });
    if (!outcome.enqueued) {
      if (outcome.reason === "has_history") {
        // A historical sent row appeared between planning and
        // writing — route it through the replay path instead of
        // fabricating a parallel history.
        const retry = await enqueueReplay(supabaseAdmin(), {
          accountId,
          originalEventId: outcome.originalEventId,
          actorUserId: userId,
        });
        if (!retry.enqueued) {
          return NextResponse.json(
            { ok: false, queued: false, reason: retry.reason },
            { status: 400 },
          );
        }
        scheduleReplayDrainSoon({ accountId, replayIds: [retry.replayId] });
        return NextResponse.json({
          ok: true,
          queued: true,
          kind: "replay",
          replayId: retry.replayId,
          deduplicated: retry.deduplicated,
        });
      }
      const messages: Record<string, string> = {
        unchanged: "This status is already recorded — nothing new to send.",
        unmapped: "This status does not map to a Meta event.",
        disabled: "CRM feedback is disabled or has no dataset configured.",
        no_meta_lead: "This lead has no Meta Lead ID and cannot be sent to Meta.",
        table_not_selected:
          "Meta CRM sending is disabled for this Workspace table. Enable this table in CRM Integration settings to send events.",
        run_not_found: "Lead not found for this workspace.",
      };
      return NextResponse.json(
        {
          error: messages[outcome.reason] ?? "Could not queue the event.",
          reason: outcome.reason,
        },
        { status: 400 },
      );
    }
    scheduleCrmDrainSoon({ accountId, eventIds: [outcome.eventId] });
    return NextResponse.json({
      ok: true,
      queued: true,
      kind: "ledger",
      eventId: outcome.eventId,
      deduplicated: outcome.deduplicated,
    });
  } catch (err) {
    // Classified errors (e.g. storage not migrated for canonical
    // event names) surface their own message + status; everything
    // else stays an uncategorized 500 without leaking internals.
    if (err instanceof MetaCrmError && err.status === 400) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 400 },
      );
    }
    return toErrorResponse(err);
  }
}
