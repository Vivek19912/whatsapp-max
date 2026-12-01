// GET /api/integrations/meta-crm/replays?original_event_id=
// POST /api/integrations/meta-crm/replays
//
// Explicit single-event dataset replay: submit one historical sent
// event to the account's CURRENT dataset. Read-only eligibility
// check (GET) returns the confirmation details PLUS the exact
// backend-built payload preview and its signed token; creation
// (POST, admin-only) redeems the token, re-validates byte-identical
// state, enqueues exactly one replay row pinned to the current
// dataset with the CONFIRMED payload snapshot, and schedules the
// prompt drain. The drain transmits the snapshot byte-identically.
//
// No bulk replay: one original event per request, one replay row
// per (original event, destination dataset) by unique key.
// Original ledger rows and claims are never modified here.

import { NextResponse } from "next/server";

import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import {
  assertPreviewFresh,
  verifyDeliveryPreviewToken,
} from "@/lib/meta-crm/delivery-preview";
import { resolveLeadMatchHashes } from "@/lib/meta-crm/matching";
import { enqueueReplay, getReplayEligibility } from "@/lib/meta-crm/replays";
import { scheduleReplayDrainSoon } from "@/lib/meta-crm/trigger";

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const url = new URL(request.url);
    const originalEventId = (url.searchParams.get("original_event_id") ?? "").trim();
    if (!originalEventId) {
      return NextResponse.json({ error: "original_event_id is required." }, { status: 400 });
    }
    const eligibility = await getReplayEligibility(ctx.supabase, {
      accountId: ctx.accountId,
      originalEventId,
    });
    return NextResponse.json({ ok: true, ...eligibility });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const originalEventId = typeof body?.original_event_id === "string" ? body.original_event_id.trim() : "";
    const previewToken =
      typeof body?.preview_token === "string" ? body.preview_token.trim() : "";
    if (!originalEventId) {
      return NextResponse.json({ error: "original_event_id is required." }, { status: 400 });
    }
    // Exact-payload confirmation requires the signed token issued
    // with the eligibility preview. Without it nothing may be
    // submitted — the user must see the payload first.
    if (!previewToken) {
      return NextResponse.json(
        { error: "preview_token is required. Fetch the payload preview first.", reason: "preview_required" },
        { status: 400 },
      );
    }
    const claims = verifyDeliveryPreviewToken(previewToken, {
      accountId: ctx.accountId,
      expectedKinds: ["replay"],
    });
    if (claims.originalEventId !== originalEventId) {
      return NextResponse.json(
        { error: "This preview token is not valid for this delivery." },
        { status: 400 },
      );
    }

    // Re-resolve eligibility on live state; require the destination
    // + payload hash to still match the preview.
    const check = await getReplayEligibility(supabaseAdmin(), {
      accountId: ctx.accountId,
      originalEventId,
    });
    if (!check.eligible || !check.info || !check.payloadPreview) {
      return NextResponse.json(
        { ok: false, queued: false, reason: check.reason ?? "missing_original", error: check.message },
        { status: 400 },
      );
    }
    if (
      check.info.destinationDatasetId !== claims.datasetId ||
      check.payloadPreview.payloadHash !== claims.payloadHash
    ) {
      return NextResponse.json(
        {
          ok: false,
          queued: false,
          reason: "stale_preview",
          error:
            "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
        },
        { status: 409 },
      );
    }
    // Byte-identical guarantee on current match data.
    const { data: origRow } = await supabaseAdmin()
      .from("meta_crm_events")
      .select("flow_run_id")
      .eq("id", originalEventId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    const runId = (origRow as { flow_run_id?: unknown } | null)?.flow_run_id;
    const match = await resolveLeadMatchHashes(supabaseAdmin(), {
      accountId: ctx.accountId,
      runId: typeof runId === "string" ? runId : "",
    });
    let confirmedBody;
    try {
      confirmedBody = assertPreviewFresh({
        claims,
        eventName: check.info.eventName as never,
        eventTimeIso: claims.eventTimeIso,
        metaLeadId: claims.metaLeadId,
        datasetId: claims.datasetId,
        match: { em: match.em, ph: match.ph },
      });
    } catch (err) {
      if (err instanceof MetaCrmError && err.code === "stale_preview") {
        return NextResponse.json(
          { ok: false, queued: false, reason: "stale_preview", error: err.message },
          { status: 409 },
        );
      }
      throw err;
    }
    const outcome = await enqueueReplay(supabaseAdmin(), {
      accountId: ctx.accountId,
      originalEventId,
      actorUserId: ctx.userId,
      payloadSnapshot: confirmedBody,
      payloadHash: claims.payloadHash,
    });
    if (!outcome.enqueued) {
      return NextResponse.json(
        { ok: false, queued: false, reason: outcome.reason },
        { status: 400 },
      );
    }
    scheduleReplayDrainSoon({ accountId: ctx.accountId, replayIds: [outcome.replayId] });
    return NextResponse.json({
      ok: true,
      queued: true,
      replayId: outcome.replayId,
      deduplicated: outcome.deduplicated,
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
