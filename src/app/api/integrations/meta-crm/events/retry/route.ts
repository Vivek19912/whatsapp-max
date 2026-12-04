// POST /api/integrations/meta-crm/events/retry
//
// Requeue one failed/skipped CRM event (or replay) for this
// workspace (admin-only). Prepare → preview → confirm: the client
// first shows the backend-generated exact payload (GET
// .../retry-preview), and this endpoint redeems the signed
// `preview_token`:
//   1. verify the token (signature, workspace, kind, expiry);
//   2. reload the row and require the stored occurrence +
//      destination to still match the token;
//   3. for legacy rows (no snapshot) require the rebuilt payload
//      to be byte-identical (409 on drift); snapshot rows resend
//      the immutable bytes by construction;
//   4. reset the SAME row to pending with an immediate retry.
// The SAME ledger row (same stored occurrence, same transition)
// is resent with no new Meta event created, so application-side
// duplicates are impossible. Never retries from the browser to
// Meta directly. Cancel (no POST) writes nothing.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import { getAccountInitialEventName } from "@/lib/meta-crm/feedback";
import {
  assertPreviewFresh,
  verifyDeliveryPreviewToken,
} from "@/lib/meta-crm/delivery-preview";
import { isCrmRequestBody } from "@/lib/meta-crm/lead-quality";
import { resolveLeadMatchHashes } from "@/lib/meta-crm/matching";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const eventId = typeof body?.event_id === "string" ? body.event_id.trim() : "";
    const replayId = typeof body?.replay_id === "string" ? body.replay_id.trim() : "";
    const previewToken =
      typeof body?.preview_token === "string" ? body.preview_token.trim() : "";
    if ((eventId === "" ? 0 : 1) + (replayId === "" ? 0 : 1) !== 1) {
      return NextResponse.json(
        { error: "Exactly one of event_id or replay_id is required." },
        { status: 400 },
      );
    }
    // Exact-payload confirmation requires the signed token issued
    // with the retry preview. Without it nothing may be requeued —
    // the user must see the payload first.
    if (!previewToken) {
      return NextResponse.json(
        { error: "preview_token is required. Fetch the payload preview first.", reason: "preview_required" },
        { status: 400 },
      );
    }
    const claims = verifyDeliveryPreviewToken(previewToken, {
      accountId: ctx.accountId,
      expectedKinds: ["retry-ledger", "retry-replay"],
    });
    const wantLedger = eventId !== "";

    if (wantLedger && (claims.kind !== "retry-ledger" || claims.rowId !== eventId)) {
      return NextResponse.json(
        { error: "This preview token is not valid for this delivery." },
        { status: 400 },
      );
    }
    if (!wantLedger && (claims.kind !== "retry-replay" || claims.rowId !== replayId)) {
      return NextResponse.json(
        { error: "This preview token is not valid for this delivery." },
        { status: 400 },
      );
    }

    if (wantLedger) {
      const { data: row, error: readErr } = await ctx.supabase
        .from("meta_crm_events")
        .select("id, status, event_time, meta_lead_id, dataset_id, payload_snapshot, payload_hash, flow_run_id")
        .eq("id", eventId)
        .eq("account_id", ctx.accountId)
        .maybeSingle();
      if (readErr) throw readErr;
      const typed = row as {
        id?: unknown;
        status?: unknown;
        event_time?: unknown;
        meta_lead_id?: unknown;
        dataset_id?: unknown;
        payload_snapshot?: unknown;
        flow_run_id?: unknown;
      } | null;
      if (!typed || typeof typed.id !== "string") {
        return NextResponse.json({ error: "Event not found." }, { status: 404 });
      }
      if (typed.status !== "failed" && typed.status !== "skipped") {
        return NextResponse.json(
          { error: "Only failed or skipped events can be retried." },
          { status: 400 },
        );
      }
      // The stored occurrence + destination must still match the
      // preview; anything else requires a fresh preview.
      if (
        typed.event_time !== claims.eventTimeIso ||
        typed.meta_lead_id !== claims.metaLeadId ||
        typed.dataset_id !== claims.datasetId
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
      // Legacy rows (no confirmed snapshot): the payload is
      // rebuilt from live match data, so require byte-identical
      // state. Snapshot rows resend the immutable confirmed bytes
      // — still verify the token hash matches the stored bytes.
      const stored = typed.payload_snapshot ?? null;
      if (stored !== null && stored !== undefined) {
        if (!isCrmRequestBody(stored)) {
          return NextResponse.json(
            { error: "The stored confirmed payload for this event is invalid and cannot be retried." },
            { status: 400 },
          );
        }
        const { hashRequestBody } = await import("@/lib/meta-crm/delivery-preview");
        if (hashRequestBody(stored) !== claims.payloadHash) {
          return NextResponse.json(
            {
              error:
                "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
              reason: "stale_preview",
            },
            { status: 409 },
          );
        }
      } else {
        const match = await resolveLeadMatchHashes(ctx.supabase, {
          accountId: ctx.accountId,
          runId: typeof typed.flow_run_id === "string" ? typed.flow_run_id : "",
        });
        try {
          assertPreviewFresh({
            claims,
            eventName: claims.eventName,
            eventTimeIso: claims.eventTimeIso,
            metaLeadId: claims.metaLeadId,
            datasetId: claims.datasetId,
            match: { em: match.em, ph: match.ph },
            // Same mapping the retry preview was built with, so a
            // config change in between fails closed with 409.
            initialEventName: await getAccountInitialEventName(
              ctx.supabase,
              ctx.accountId,
            ),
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
      }

      const { error: updateErr } = await ctx.supabase
        .from("meta_crm_events")
        .update({
          status: "pending",
          attempts: 0,
          last_error: null,
          next_retry_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", eventId)
        .eq("account_id", ctx.accountId);
      if (updateErr) throw updateErr;

      const { scheduleCrmDrainSoon } = await import("@/lib/meta-crm/trigger");
      scheduleCrmDrainSoon({ accountId: ctx.accountId });

      return NextResponse.json({ ok: true, retried: true });
    }

    // Replay retry: the SAME replay row (pinned destination,
    // original occurrence) is resent — never a new replay.
    const { data: rrow, error: rreadErr } = await ctx.supabase
      .from("meta_crm_replays")
      .select("id, status, event_time, meta_lead_id, destination_dataset_id, payload_snapshot, flow_run_id")
      .eq("id", replayId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (rreadErr) throw rreadErr;
    const rtyped = rrow as {
      id?: unknown;
      status?: unknown;
      event_time?: unknown;
      meta_lead_id?: unknown;
      destination_dataset_id?: unknown;
      payload_snapshot?: unknown;
      flow_run_id?: unknown;
    } | null;
    if (!rtyped || typeof rtyped.id !== "string") {
      return NextResponse.json({ error: "Replay not found." }, { status: 404 });
    }
    if (rtyped.status !== "failed" && rtyped.status !== "skipped") {
      return NextResponse.json(
        { error: "Only failed or skipped replays can be retried." },
        { status: 400 },
      );
    }
    if (
      rtyped.event_time !== claims.eventTimeIso ||
      rtyped.meta_lead_id !== claims.metaLeadId ||
      rtyped.destination_dataset_id !== claims.datasetId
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
    const rstored = rtyped.payload_snapshot ?? null;
    if (rstored !== null && rstored !== undefined) {
      if (!isCrmRequestBody(rstored)) {
        return NextResponse.json(
          { error: "The stored confirmed payload for this replay is invalid and cannot be retried." },
          { status: 400 },
        );
      }
      const { hashRequestBody } = await import("@/lib/meta-crm/delivery-preview");
      if (hashRequestBody(rstored) !== claims.payloadHash) {
        return NextResponse.json(
          {
            error:
              "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
            reason: "stale_preview",
          },
          { status: 409 },
        );
      }
    } else {
      const match = await resolveLeadMatchHashes(ctx.supabase, {
        accountId: ctx.accountId,
        runId: typeof rtyped.flow_run_id === "string" ? rtyped.flow_run_id : "",
      });
      try {
        assertPreviewFresh({
          claims,
          eventName: claims.eventName,
          eventTimeIso: claims.eventTimeIso,
          metaLeadId: claims.metaLeadId,
          datasetId: claims.datasetId,
          match: { em: match.em, ph: match.ph },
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
    }

    const { error: rupdateErr } = await ctx.supabase
      .from("meta_crm_replays")
      .update({
        status: "pending",
        attempts: 0,
        last_error: null,
        next_retry_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", replayId)
      .eq("account_id", ctx.accountId);
    if (rupdateErr) throw rupdateErr;

    const { scheduleReplayDrainSoon } = await import("@/lib/meta-crm/trigger");
    scheduleReplayDrainSoon({ accountId: ctx.accountId });

    return NextResponse.json({ ok: true, retried: true });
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
