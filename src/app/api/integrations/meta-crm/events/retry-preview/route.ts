// GET /api/integrations/meta-crm/events/retry-preview?event_id= | ?replay_id=
//
// Read-only exact-payload preview for retrying one failed/skipped
// CRM event (or replay) for this workspace. Returns the COMPLETE
// backend-built request body that confirming WOULD resend — a
// stored confirmed snapshot when the row carries one, else the
// deterministic rebuild (the same bytes the drain sends today) —
// plus a signed preview token. Never writes, never touches Meta.
// The retry confirm redeems the token and requires byte-identical
// state. Admin-only, like the retry itself.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import { getRetryLedgerPreview } from "@/lib/meta-crm/preview";
import { getRetryReplayPreview } from "@/lib/meta-crm/replays";
import { previewEndpointFor } from "@/lib/meta-crm/delivery-preview";

export async function GET(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const url = new URL(request.url);
    const eventId = (url.searchParams.get("event_id") ?? "").trim();
    const replayId = (url.searchParams.get("replay_id") ?? "").trim();
    if ((eventId === "" ? 0 : 1) + (replayId === "" ? 0 : 1) !== 1) {
      return NextResponse.json(
        { error: "Exactly one of event_id or replay_id is required." },
        { status: 400 },
      );
    }
    if (eventId !== "") {
      const preview = await getRetryLedgerPreview(ctx.supabase, {
        accountId: ctx.accountId,
        eventId,
      });
      if (!preview.sendable || !preview.datasetId) {
        return NextResponse.json({ ok: true, ...preview });
      }
      return NextResponse.json({
        ok: true,
        ...preview,
        deliveryType: "Retry",
        endpoint: previewEndpointFor(preview.datasetId),
      });
    }
    const preview = await getRetryReplayPreview(ctx.supabase, {
      accountId: ctx.accountId,
      replayId,
    });
    if (!preview.sendable || !preview.destinationDatasetId) {
      return NextResponse.json({ ok: true, ...preview });
    }
    return NextResponse.json({
      ok: true,
      ...preview,
      deliveryType: "Retry",
      endpoint: previewEndpointFor(preview.destinationDatasetId),
    });
  } catch (err) {
    if (err instanceof MetaCrmError && (err.status === 400 || err.status === 409 || err.status === 410)) {
      return NextResponse.json(
        { error: err.message, code: err.code, reason: err.code },
        { status: err.status },
      );
    }
    return toErrorResponse(err);
  }
}
