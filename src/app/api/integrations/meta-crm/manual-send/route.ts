// POST /api/integrations/meta-crm/manual-send
//
// The explicit confirm step for a Lead Quality → Meta CRM status
// change. Selecting a status never sends; the client first shows
// the backend-generated exact-payload preview (GET .../preview
// with `to_quality`), and this endpoint redeems the signed
// `preview_token`:
//   1. verify the token (signature, workspace, kind, expiry);
//   2. re-assemble the preview from LIVE db state;
//   3. refuse gated states (400 + fresh preview, never a send);
//   4. require byte-identical state vs the token (409 + fresh
//      preview when the status, dataset, lead, matching data, or
//      occurrence changed underneath);
//   5. save the confirmed status, then enqueue through the
//      existing durable outbox with the CONFIRMED payload snapshot
//      (idempotent via the ledger unique key — double taps collapse
//      to one row);
//   6. schedule the targeted prompt drain (Meta stays OUTSIDE the
//      request path; the cron remains the fallback). The drain
//      transmits the stored snapshot byte-identically.
//
// Agent+ (same writers who may save the status); agents on Meta
// tables are additionally restricted to their own assigned leads,
// mirroring the save path. Never fabricates identifiers, never
// returns tokens. Retired CAPI untouched.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import {
  assertPreviewFresh,
  verifyDeliveryPreviewToken,
} from "@/lib/meta-crm/delivery-preview";
import { resolveLeadMatchHashes } from "@/lib/meta-crm/matching";
import {
  assembleLeadQualityPreview,
  resolveManualFromQuality,
} from "@/lib/meta-crm/preview";
import {
  enqueueLeadQualityEvent,
  getAccountInitialEventName,
} from "@/lib/meta-crm/feedback";

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const flowId = typeof body?.flow_id === "string" ? body.flow_id.trim() : "";
    const runId = typeof body?.run_id === "string" ? body.run_id.trim() : "";
    const previewId =
      typeof body?.preview_id === "string" ? body.preview_id.trim() : "";
    const previewToken =
      typeof body?.preview_token === "string" ? body.preview_token.trim() : "";
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }
    // Exact-payload confirmation requires the signed token issued
    // with the preview. The legacy `preview_id` path is kept for
    // compatibility but can never submit without the token.
    if (!previewToken) {
      return NextResponse.json(
        { error: "preview_token is required. Fetch the payload preview first.", reason: "preview_required" },
        { status: 400 },
      );
    }
    const claims = verifyDeliveryPreviewToken(previewToken, {
      accountId,
      expectedKinds: ["transition"],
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

    // The token pins the flow/run it was prepared for.
    if (
      (claims.flowId && claims.flowId !== flowId) ||
      (claims.runId && claims.runId !== runId)
    ) {
      return NextResponse.json(
        { error: "This preview token is not valid for this delivery." },
        { status: 400 },
      );
    }

    // Re-assemble from live state: the preview the user saw may be
    // stale (status/dataset/lead/matching changed underneath). The
    // assembled state must still equal the token's pinned inputs —
    // any drift requires a fresh preview, never a silent send.
    const preview = await assembleLeadQualityPreview(supabase, {
      accountId,
      flowId,
      runId,
    });
    if (!preview.sendable || !preview.previewId) {
      return NextResponse.json(
        {
          error: preview.message,
          reason: preview.reason,
          preview,
        },
        { status: 400 },
      );
    }
    const drifted =
      preview.status !== claims.toQuality ||
      preview.occurrenceTimeIso !== claims.eventTimeIso ||
      preview.datasetId !== claims.datasetId ||
      preview.metaLeadId !== claims.metaLeadId ||
      (preview.eventName ?? null) !== claims.eventName;
    // Legacy staleness pin (non-token inputs) still enforced.
    if (
      drifted ||
      (previewId !== "" && preview.previewId !== previewId)
    ) {
      const fresh = await assembleLeadQualityPreview(supabase, {
        accountId,
        flowId,
        runId,
      });
      return NextResponse.json(
        {
          error:
            "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
          reason: "stale_preview",
          preview: fresh,
        },
        { status: 409 },
      );
    }

    // Byte-identical guarantee: rebuild from CURRENT live inputs
    // and require the exact wire bytes the user previewed. Any
    // drift (status, dataset, lead, matching data, occurrence, or
    // the workspace's configured initial-event name) → 409, never
    // a silent different send.
    const match = await resolveLeadMatchHashes(supabase, { accountId, runId });
    let confirmedBody;
    try {
      confirmedBody = assertPreviewFresh({
        claims,
        eventName: preview.eventName ?? claims.eventName,
        eventTimeIso: preview.occurrenceTimeIso ?? claims.eventTimeIso,
        metaLeadId: preview.metaLeadId ?? claims.metaLeadId,
        datasetId: preview.datasetId ?? claims.datasetId,
        match: { em: match.em, ph: match.ph },
        initialEventName: await getAccountInitialEventName(supabase, accountId),
      });
    } catch (err) {
      if (err instanceof MetaCrmError && err.code === "stale_preview") {
        const fresh = await assembleLeadQualityPreview(supabase, {
          accountId,
          flowId,
          runId,
        });
        return NextResponse.json(
          { error: err.message, reason: "stale_preview", preview: fresh },
          { status: 409 },
        );
      }
      throw err;
    }

    // Chain from_quality off the lead's latest sent row so repeat
    // sends of an unchanged status collapse to "unchanged" instead
    // of fabricating new transitions. The delivered event_time is
    // the token-pinned occurrence instant — never the send-click
    // moment, never refreshed on retry.
    const fromQuality = await resolveManualFromQuality(supabase, {
      accountId,
      runId,
    });
    const occurrenceIso = claims.eventTimeIso;
    const outcome = await enqueueLeadQualityEvent(supabaseAdmin(), {
      accountId,
      flowId,
      runId,
      fromQuality,
      toQuality: preview.status,
      eventTimeIso: occurrenceIso,
      actorUserId: userId,
      payloadSnapshot: confirmedBody,
      payloadHash: claims.payloadHash,
    });

    const { scheduleCrmDrainSoon } = await import("@/lib/meta-crm/trigger");
    if (outcome.enqueued) {
      // Targeted prompt drain for just this row; the pending-only
      // gate inside the drain keeps an already-sent duplicate from
      // ever being re-sent by a concurrent tap.
      scheduleCrmDrainSoon({ accountId, eventIds: [outcome.eventId] });
      const fresh = await assembleLeadQualityPreview(supabase, {
        accountId,
        flowId,
        runId,
      });
      return NextResponse.json({
        ok: true,
        queued: true,
        eventId: outcome.eventId,
        deduplicated: outcome.deduplicated,
        preview: fresh,
      });
    }

    // Unchanged (the latest ledger row already records this exact
    // status) or another skip — never a send, reported honestly.
    if (outcome.reason === "no_meta_lead" || outcome.reason === "disabled") {
      const fresh = await assembleLeadQualityPreview(supabase, {
        accountId,
        flowId,
        runId,
      });
      return NextResponse.json(
        { error: fresh.message, reason: fresh.reason, preview: fresh },
        { status: 400 },
      );
    }
    const fresh = await assembleLeadQualityPreview(supabase, {
      accountId,
      flowId,
      runId,
    });
    return NextResponse.json({
      ok: true,
      queued: false,
      deduplicated: true,
      reason: outcome.reason,
      preview: fresh,
    });
  } catch (err) {
    // Classified preview/validation errors surface their own
    // status (missing token, tampered token, expired preview,
    // stale state); everything else stays an uncategorized 500
    // without leaking internals.
    if (err instanceof MetaCrmError && (err.status === 400 || err.status === 409 || err.status === 410)) {
      return NextResponse.json(
        { error: err.message, code: err.code, reason: err.code },
        { status: err.status },
      );
    }
    return toErrorResponse(err);
  }
}
