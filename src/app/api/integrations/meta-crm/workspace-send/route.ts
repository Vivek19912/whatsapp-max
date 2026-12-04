// POST /api/integrations/meta-crm/workspace-send
//
// Explicit first-time Workspace delivery confirm for one lead +
// event to the account's CURRENT dataset. Agent+ (same writers who
// may save the status); agents on Meta tables are additionally
// restricted to their own assigned leads, mirroring the save and
// manual-send paths.
//
// Prepare → preview → confirm → submit: the client first shows the
// backend-generated EXACT payload (GET .../workspace-origin,
// `firstSend.payloadPreview`), and this endpoint redeems the
// signed `preview_token`:
//   1. verify the token (signature, workspace, kind, expiry);
//   2. re-run planWorkspaceSend() on live state (blocked gates
//      return 400; an existing Y delivery is reported, never
//      duplicated; a historical sent occurrence elsewhere routes
//      to the audited replay path);
//   3. require byte-identical state vs the token (409 + fresh
//      preview on drift);
//   4. otherwise enqueueFreshWorkspaceEvent() creates exactly one
//      new ledger row for Y with the CONFIRMED payload snapshot
//      (atomic claim RPC — concurrent taps collapse to one row as
//      deduplicated);
//   5. schedule the targeted prompt drain (Meta stays OUTSIDE the
//      request path; the cron remains the fallback). The drain
//      transmits the stored snapshot byte-identically.
//
// A missing previous delivery never blocks a first submission.
// Cancel (no POST) writes nothing and sends nothing.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import {
  assertPreviewFresh,
  verifyDeliveryPreviewToken,
  type PreviewTokenClaims,
} from "@/lib/meta-crm/delivery-preview";
import { isCrmEventName } from "@/lib/meta-crm/lead-quality";
import { resolveLeadMatchHashes } from "@/lib/meta-crm/matching";
import {
  enqueueFreshWorkspaceEvent,
  getAccountInitialEventName,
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
    const previewToken =
      typeof body?.preview_token === "string" ? body.preview_token.trim() : "";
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
    // Exact-payload confirmation requires the signed token issued
    // with the workspace-origin preview. Without it nothing may be
    // submitted — the user must see the payload first.
    if (!previewToken) {
      return NextResponse.json(
        { error: "preview_token is required. Fetch the payload preview first.", reason: "preview_required" },
        { status: 400 },
      );
    }
    const claims = verifyDeliveryPreviewToken(previewToken, {
      accountId,
      expectedKinds: ["ledger-first", "replay"],
    });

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
      // Historical sent occurrence elsewhere: the audited replay
      // path preserves the original timestamp/transition. The
      // token must be the replay-kind preview for THIS original
      // event; otherwise require a fresh preview.
      if (
        claims.kind !== "replay" ||
        claims.originalEventId !== plan.originalEventId ||
        claims.datasetId !== plan.currentDatasetId ||
        claims.eventName !== eventNameRaw
      ) {
        return NextResponse.json(
          {
            error:
              "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
            reason: "stale_preview",
          },
          { status: 409 },
        );
      }
      const outcome = await enqueueReplayFromToken(supabaseAdmin(), {
        accountId,
        originalEventId: plan.originalEventId,
        actorUserId: userId,
        claims,
      });
      if (!outcome.ok) {
        return NextResponse.json(
          { error: outcome.error, reason: outcome.reason },
          { status: outcome.status },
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

    // First-time delivery: exactly one new ledger row for Y. The
    // token pins the occurrence + dataset + identity; any drift
    // requires a fresh preview.
    if (
      claims.kind !== "ledger-first" ||
      claims.datasetId !== plan.currentDatasetId ||
      claims.eventName !== eventNameRaw ||
      claims.metaLeadId !== plan.metaLeadId
    ) {
      return NextResponse.json(
        {
          error:
            "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
          reason: "stale_preview",
        },
        { status: 409 },
      );
    }
    const match = await resolveLeadMatchHashes(supabase, { accountId, runId });
    let confirmedBody;
    try {
      confirmedBody = assertPreviewFresh({
        claims,
        eventName: plan.eventName,
        eventTimeIso: claims.eventTimeIso,
        metaLeadId: plan.metaLeadId,
        datasetId: plan.currentDatasetId,
        match: { em: match.em, ph: match.ph },
        initialEventName: await getAccountInitialEventName(supabase, accountId),
      });
    } catch (err) {
      if (err instanceof MetaCrmError && err.code === "stale_preview") {
        return NextResponse.json(
          { error: err.message, reason: "stale_preview" },
          { status: 409 },
        );
      }
      throw err;
    }
    const outcome = await enqueueFreshWorkspaceEvent(supabaseAdmin(), {
      accountId,
      flowId,
      runId,
      eventName: plan.eventName,
      displayValue: plan.toQuality,
      eventTimeIso: claims.eventTimeIso,
      actorUserId: userId,
      payloadSnapshot: confirmedBody,
      payloadHash: claims.payloadHash,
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
    if (err instanceof MetaCrmError && (err.status === 400 || err.status === 409 || err.status === 410)) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return toErrorResponse(err);
  }
}

/**
 * Replay confirm for the workspace-send path: re-resolves the
 * eligibility on live state, requires the token's original event
 * + destination to still match, and enqueues with the CONFIRMED
 * payload snapshot. Returns a route-shaped result.
 */
async function enqueueReplayFromToken(
  db: Parameters<typeof enqueueReplay>[0],
  args: {
    accountId: string;
    originalEventId: string;
    actorUserId: string | null;
    claims: PreviewTokenClaims;
  },
): Promise<
  | { ok: true; replayId: string; deduplicated: boolean }
  | { ok: false; error: string; reason: string; status: number }
> {
  const { getReplayEligibility } = await import("@/lib/meta-crm/replays");
  const { resolveLeadMatchHashes: resolveMatch } = await import("@/lib/meta-crm/matching");
  const { assertPreviewFresh: assertFresh } = await import("@/lib/meta-crm/delivery-preview");
  // Re-resolve on live state so a dataset switch or table change
  // between preview and confirm fails closed with a fresh state.
  const check = await getReplayEligibility(db, {
    accountId: args.accountId,
    originalEventId: args.originalEventId,
  });
  if (!check.eligible || !check.info || !check.payloadPreview) {
    return {
      ok: false,
      error: check.message,
      reason: check.reason ?? "missing_original",
      status: 400,
    };
  }
  if (
    check.info.destinationDatasetId !== args.claims.datasetId ||
    check.payloadPreview.payloadHash !== args.claims.payloadHash
  ) {
    return {
      ok: false,
      error:
        "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
      reason: "stale_preview",
      status: 409,
    };
  }
  // Byte-identical guarantee on current match data.
  const runId = await readOriginalRunId(db, args.accountId, args.originalEventId);
  const match = await resolveMatch(db, { accountId: args.accountId, runId: runId ?? "" });
  let confirmedBody;
  try {
    confirmedBody = assertFresh({
      claims: args.claims,
      eventName: check.info.eventName as never,
      eventTimeIso: args.claims.eventTimeIso,
      metaLeadId: args.claims.metaLeadId,
      datasetId: args.claims.datasetId,
      match: { em: match.em, ph: match.ph },
    });
  } catch (err) {
    if (err instanceof MetaCrmError && err.code === "stale_preview") {
      return { ok: false, error: err.message, reason: "stale_preview", status: 409 };
    }
    throw err;
  }
  const outcome = await enqueueReplay(db, {
    accountId: args.accountId,
    originalEventId: args.originalEventId,
    actorUserId: args.actorUserId,
    payloadSnapshot: confirmedBody,
    payloadHash: args.claims.payloadHash,
  });
  if (!outcome.enqueued) {
    return { ok: false, error: "Could not queue the replay.", reason: outcome.reason, status: 400 };
  }
  return { ok: true, replayId: outcome.replayId, deduplicated: outcome.deduplicated };
}

async function readOriginalRunId(
  db: Parameters<typeof enqueueReplay>[0],
  accountId: string,
  originalEventId: string,
): Promise<string | null> {
  try {
    const { data } = await db
      .from("meta_crm_events")
      .select("flow_run_id")
      .eq("id", originalEventId)
      .eq("account_id", accountId)
      .maybeSingle();
    const runId = (data as { flow_run_id?: unknown } | null)?.flow_run_id;
    return typeof runId === "string" ? runId : null;
  } catch {
    return null;
  }
}
