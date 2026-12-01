// GET /api/integrations/meta-crm/preview?flow_id=&run_id=[&to_quality=]
//
// Backend-generated send preview for the manual Lead Quality →
// Meta CRM flow. Read-only: never writes, never touches Meta.
// Returns the effective status, mapped event, dataset + Meta Lead
// IDs, the timestamp behavior, the FULL payload JSON built by the
// SAME builder the send path uses, and the latest ledger state for
// the lead — plus a server-generated preview id and a signed
// preview token binding the EXACT wire bytes for the confirm step.
//
// `to_quality` (optional): preview an UNSAVED status change
// (transition confirm flow). Still read-only — nothing is saved
// or sent; the confirm step redeems `previewToken` and performs
// the save+enqueue atomically. Cancel = zero writes.
//
// Any authenticated workspace member may preview (viewer-safe:
// no tokens, no secrets in the response).

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import {
  assembleLeadQualityPreview,
  attachPreviewToken,
  prepareTransitionPreview,
} from "@/lib/meta-crm/preview";
import {
  deliveryTypeForKind,
  previewEndpointFor,
} from "@/lib/meta-crm/delivery-preview";

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const url = new URL(request.url);
    const flowId = (url.searchParams.get("flow_id") ?? "").trim();
    const runId = (url.searchParams.get("run_id") ?? "").trim();
    const toQualityRaw = (url.searchParams.get("to_quality") ?? "").trim();
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }

    // Transition preview for an unsaved candidate value: the exact
    // payload that confirming would submit (save+enqueue happen
    // only on confirm with the signed token).
    if (toQualityRaw !== "") {
      const prepared = await prepareTransitionPreview(ctx.supabase, {
        accountId: ctx.accountId,
        flowId,
        runId,
        toQuality: toQualityRaw,
      });
      const { preview } = prepared;
      if (!preview.sendable || !preview.requestBody) {
        return NextResponse.json({ ok: true, preview });
      }
      return NextResponse.json({
        ok: true,
        preview: {
          ...preview,
          deliveryType: deliveryTypeForKind("transition"),
          previewToken: prepared.previewToken,
          payloadHash: prepared.payloadHash,
          expiresAt: prepared.expiresAt,
          endpoint: preview.datasetId ? previewEndpointFor(preview.datasetId) : null,
        },
      });
    }

    const preview = await assembleLeadQualityPreview(ctx.supabase, {
      accountId: ctx.accountId,
      flowId,
      runId,
    });
    if (!preview.sendable || !preview.requestBody) {
      return NextResponse.json({ ok: true, preview });
    }
    // Token for the stored-status send: binds the exact bytes the
    // confirm step must reproduce.
    const attached = await attachPreviewToken(ctx.supabase, {
      accountId: ctx.accountId,
      flowId,
      runId,
      kind: "transition",
      preview,
    });
    if (!attached) {
      return NextResponse.json({ ok: true, preview });
    }
    return NextResponse.json({
      ok: true,
      preview: {
        ...preview,
        deliveryType: deliveryTypeForKind("transition"),
        previewToken: attached.previewToken,
        payloadHash: attached.payloadHash,
        expiresAt: attached.expiresAt,
        endpoint: preview.datasetId ? previewEndpointFor(preview.datasetId) : null,
      },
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
