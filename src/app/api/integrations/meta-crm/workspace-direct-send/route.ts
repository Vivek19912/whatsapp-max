// POST /api/integrations/meta-crm/workspace-direct-send
//
// Single-operation direct send for Workspace Lead Quality picks:
// select → send, with NO confirmation modal. The frontend persists
// the picked status through the existing send-free save path and
// then calls this endpoint once; this endpoint prepares the exact
// payload server-side (same canonical builders), mints AND verifies
// a preview token internally (never exposed to the client), claims
// exactly one delivery through the existing atomic ledger/replay
// paths, and schedules the prompt drain. Meta stays OUTSIDE the
// request path; the cron remains the fallback.
//
// Duplicate protection is unchanged and server-side:
// planWorkspaceSend ledger-exists short-circuits repeats, the atomic
// claim RPC serializes concurrent taps, unique constraints collapse
// races to the canonical row as deduplicated, and cross-dataset
// deliveries reuse the audited replay path. Uncertain/failed
// histories are never resent here — failed rows go through the
// deliberate Event History retry flow, and already-sent/pending
// rows are reported, not resent. Event History stays read-only.

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";
import { MetaCrmError } from "@/lib/meta-crm/datasets";
import {
  assertPreviewFresh,
  prepareDeliveryPreview,
  verifyDeliveryPreviewToken,
} from "@/lib/meta-crm/delivery-preview";
import {
  enqueueFreshWorkspaceEvent,
  enqueueLeadQualityEvent,
  planWorkspaceSend,
} from "@/lib/meta-crm/feedback";
import { INITIAL_LEAD_DISPLAY, leadQualityToEvent } from "@/lib/meta-crm/lead-quality";
import { resolveLeadMatchHashes } from "@/lib/meta-crm/matching";
import { enqueueReplay, getReplayEligibility } from "@/lib/meta-crm/replays";
import {
  scheduleCrmDrainSoon,
  scheduleReplayDrainSoon,
} from "@/lib/meta-crm/trigger";

type DirectSendDelivery =
  | {
      state: "queued";
      kind: "ledger" | "replay" | "transition";
      eventId?: string;
      replayId?: string;
      deduplicated: boolean;
      message: string;
    }
  | {
      state: "duplicate";
      eventName: string;
      deliveryStatus: "sent" | "pending" | "failed" | "skipped";
      message: string;
    }
  | { state: "blocked"; reason: string; message: string }
  | { state: "none"; reason: string; message: string };

const BLOCKED_MESSAGES: Record<string, string> = {
  unchanged: "This status is already recorded — nothing new to send.",
  unmapped: "This status does not map to a Meta event.",
  disabled: "CRM feedback is disabled or has no dataset configured.",
  no_meta_lead: "This lead has no Meta Lead ID and cannot be sent to Meta.",
  table_not_selected:
    "Meta CRM sending is disabled for this Workspace table. Enable this table in CRM Integration settings to send events.",
  run_not_found: "Lead not found for this workspace.",
  no_token: "No Meta CRM access token is configured for this workspace.",
  missing_params: "Lead reference is missing.",
  no_column: "This table has no Lead Quality column, so there is nothing to send.",
};

function blocked(reason: string): DirectSendDelivery {
  return {
    state: "blocked",
    reason,
    message: BLOCKED_MESSAGES[reason] ?? "This event cannot be sent right now.",
  };
}

/**
 * Live stored Lead Quality value for one run (same column rule as
 * the save and preview paths). Null when unset or when the table
 * has no Lead Quality column.
 */
async function readLiveStored(
  db: Parameters<typeof planWorkspaceSend>[0],
  args: { accountId: string; flowId: string; runId: string },
): Promise<{ stored: string | null; hasColumn: boolean }> {
  const { data: field, error: fieldErr } = await db
    .from("workspace_fields")
    .select("id")
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId)
    .ilike("name", "Lead Quality")
    .maybeSingle();
  if (fieldErr) throw fieldErr;
  const fieldId = (field as { id?: unknown } | null)?.id;
  if (typeof fieldId !== "string" || fieldId === "") {
    return { stored: null, hasColumn: false };
  }
  const { data: row, error: rowErr } = await db
    .from("workspace_values")
    .select("value_text")
    .eq("account_id", args.accountId)
    .eq("field_id", fieldId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (rowErr) throw rowErr;
  const stored = (row as { value_text?: unknown } | null)?.value_text;
  return { stored: typeof stored === "string" ? stored : null, hasColumn: true };
}

function duplicateMessage(deliveryStatus: string, eventName: string): string {
  if (deliveryStatus === "sent") return `${eventName} has already been sent to Meta for this lead.`;
  if (deliveryStatus === "pending") return `${eventName} is already queued for delivery to Meta.`;
  return `${eventName} was already recorded (${deliveryStatus}).`;
}

/**
 * Occurrence instant for a manual initial Lead send: the lead's own
 * creation moment (Meta creation instant, then ingestion, then the
 * run start), mirroring the preview assembly's fallback chain.
 * Returns null when nothing usable exists — callers must fail
 * closed rather than fabricate a timestamp.
 */
async function resolveInitialOccurrenceIso(
  db: Parameters<typeof planWorkspaceSend>[0],
  args: { accountId: string; flowId: string; runId: string },
): Promise<string | null> {
  const { data: run } = await db
    .from("flow_runs")
    .select("started_at")
    .eq("id", args.runId)
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId)
    .maybeSingle();
  const { data: sub } = await db
    .from("meta_lead_submissions")
    .select("meta_created_time, created_at")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  const s = sub as { meta_created_time?: unknown; created_at?: unknown } | null;
  const r = run as { started_at?: unknown } | null;
  const raw =
    (typeof s?.meta_created_time === "string" && s.meta_created_time) ||
    (typeof s?.created_at === "string" && s.created_at) ||
    (typeof r?.started_at === "string" && r.started_at) ||
    null;
  if (!raw || Number.isNaN(Date.parse(raw))) return null;
  return raw;
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const flowId = typeof body?.flow_id === "string" ? body.flow_id.trim() : "";
    const runId = typeof body?.run_id === "string" ? body.run_id.trim() : "";
    const value = typeof body?.value === "string" ? body.value : null;
    const fromDisplayRaw = typeof body?.from_display === "string" ? body.from_display : "";
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      return NextResponse.json(
        { error: "A Lead Quality value is required.", reason: "missing_params" },
        { status: 400 },
      );
    }
    const displayValue = value.trim();

    // Manual Initial Lead action: the dropdown sends the display
    // label "Initial Lead" without persisting any status. It maps
    // to the canonical "Lead" event (wire name `initial_lead`).
    // Unlike status picks, nothing is read from or written to
    // workspace_values — the stored qualification stays untouched.
    const isInitialLead = displayValue === INITIAL_LEAD_DISPLAY;
    // to_quality stays canonical ("Lead"), exactly like automatic
    // initial sends. `displayValue` ("Initial Lead" here) is only
    // ever used for user-facing messages — never for mapping or
    // storage.
    const planValue = isInitialLead ? "Lead" : displayValue;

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

    const eventName = isInitialLead ? "Lead" : leadQualityToEvent(displayValue);
    if (!eventName) {
      // Unmapped pick: the save path already persisted the status;
      // there is simply nothing to submit.
      return NextResponse.json({
        ok: true,
        saved: false,
        delivery: {
          state: "none",
          reason: "unmapped",
          message: "Status saved. This status does not map to a Meta event.",
        } satisfies DirectSendDelivery,
      });
    }

    // Fail closed on drift between the saved status and this
    // submission: the save must have landed (or nothing changed)
    // before any delivery is claimed. A concurrent edit fails here
    // with 409 instead of sending for a stale value.
    // Skipped for manual initial sends: no status is read or
    // written, so there is no saved value to drift against.
    if (!isInitialLead) {
      const live = await readLiveStored(supabase, { accountId, flowId, runId });
      if (!live.hasColumn) {
        return NextResponse.json(
          { ok: true, saved: false, delivery: blocked("no_column") },
          { status: 200 },
        );
      }
      if (live.stored !== displayValue) {
        return NextResponse.json(
          {
            error:
              "The status changed before the send completed. Re-select the value to send it.",
            reason: "stale_state",
          },
          { status: 409 },
        );
      }
    }

    // Optional pre-save display value for transition fidelity
    // (Event History shows the true previous → new transition).
    // Audit text only: the plan, token, and claim below all
    // re-derive from live server state, so a tampered value can
    // never widen delivery — at worst it mislabels one ledger row
    // the caller could already mislabel by saving display values.
    // Manual initial sends carry no transition (no from_display).
    const fromDisplay = isInitialLead ? "" : fromDisplayRaw.trim().slice(0, 200);
    const isTransition = fromDisplay !== "" && fromDisplay !== planValue;

    const plan = await planWorkspaceSend(supabase, {
      accountId,
      flowId,
      runId,
      eventName,
      displayValue: planValue,
    });

    if (plan.kind === "blocked") {
      return NextResponse.json(
        {
          ok: true,
          saved: false,
          delivery: blocked(plan.reason),
        },
        { status: 200 },
      );
    }

    if (plan.kind === "ledger-exists") {
      // A delivery already tracks this identity for Y — report it
      // honestly instead of creating another row. Failed/skipped
      // rows are deliberately NOT resent here; the Event History
      // retry flow owns deliberate retries.
      const deliveryStatus = plan.deliveryStatus;
      return NextResponse.json({
        ok: true,
        saved: false,
        already: true,
        deliveryStatus,
        eventId: plan.eventId,
        delivery: {
          state: "duplicate",
          eventName,
          deliveryStatus,
          message: duplicateMessage(deliveryStatus, displayValue),
        } satisfies DirectSendDelivery,
      });
    }

    if (plan.kind === "replay") {
      // Cross-dataset delivery of a historical sent occurrence:
      // audited replay path with an internally minted + verified
      // token. Same integrity chain as the confirm flow, minus
      // the browser round-trip.
      const check = await getReplayEligibility(supabaseAdmin(), {
        accountId,
        originalEventId: plan.originalEventId,
      });
      if (!check.eligible || !check.info || !check.payloadPreview) {
        return NextResponse.json(
          {
            ok: true,
            saved: false,
            delivery: {
              state: "blocked",
              reason: check.reason ?? "missing_original",
              message: check.message,
            } satisfies DirectSendDelivery,
          },
          { status: 200 },
        );
      }
      const claims = verifyDeliveryPreviewToken(check.payloadPreview.previewToken, {
        accountId,
        expectedKinds: ["replay"],
      });
      const runIdForMatch = await readOriginalRunId(supabaseAdmin(), accountId, plan.originalEventId);
      const match = await resolveLeadMatchHashes(supabase, {
        accountId,
        runId: runIdForMatch ?? runId,
      });
      const confirmedBody = assertPreviewFresh({
        claims,
        eventName: check.info.eventName as typeof eventName,
        eventTimeIso: claims.eventTimeIso,
        metaLeadId: claims.metaLeadId,
        datasetId: claims.datasetId,
        match: { em: match.em, ph: match.ph },
      });
      const outcome = await enqueueReplay(supabaseAdmin(), {
        accountId,
        originalEventId: plan.originalEventId,
        actorUserId: userId,
        payloadSnapshot: confirmedBody,
        payloadHash: claims.payloadHash,
      });
      if (!outcome.enqueued) {
        return NextResponse.json(
          {
            ok: true,
            saved: false,
            delivery: {
              state: "blocked",
              reason: outcome.reason,
              message: "This event cannot be sent right now.",
            } satisfies DirectSendDelivery,
          },
          { status: 200 },
        );
      }
      scheduleReplayDrainSoon({ accountId, replayIds: [outcome.replayId] });
      return NextResponse.json({
        ok: true,
        saved: false,
        queued: true,
        kind: "replay",
        replayId: outcome.replayId,
        deduplicated: outcome.deduplicated,
        delivery: {
          state: "queued",
          kind: "replay",
          replayId: outcome.replayId,
          deduplicated: outcome.deduplicated,
          message: outcome.deduplicated
            ? "Already queued for the current dataset."
            : "Event queued for delivery to Meta.",
        } satisfies DirectSendDelivery,
      });
    }

    // Fresh delivery for Y. The internal token pins the exact
    // occurrence + bytes and is verified before any write, exactly
    // like the confirm flow — except the user never sees it.
    // Manual initial sends carry the lead's own creation instant as
    // the occurrence (same fallback chain as the preview path),
    // never the send moment. Status changes keep using now.
    let occurrenceIso = new Date().toISOString();
    if (isInitialLead) {
      const created = await resolveInitialOccurrenceIso(supabase, {
        accountId,
        flowId,
        runId,
      });
      if (!created) {
        return NextResponse.json(
          {
            error: "The lead creation time is unavailable, so the initial event cannot be sent without inventing a timestamp.",
            reason: "invalid_timestamp",
          },
          { status: 400 },
        );
      }
      occurrenceIso = created;
    }
    const match = await resolveLeadMatchHashes(supabase, { accountId, runId });
    const prepared = prepareDeliveryPreview({
      kind: isTransition ? "transition" : "ledger-first",
      accountId,
      datasetId: plan.currentDatasetId,
      eventName: plan.eventName,
      eventTimeIso: occurrenceIso,
      metaLeadId: plan.metaLeadId,
      match: { em: match.em, ph: match.ph },
      fromQuality: isTransition ? fromDisplay : plan.fromQuality,
      toQuality: isTransition ? displayValue : plan.toQuality,
      flowId,
      runId,
    });
    const claims = verifyDeliveryPreviewToken(prepared.previewToken, {
      accountId,
      expectedKinds: isTransition ? ["transition"] : ["ledger-first"],
    });
    const confirmedBody = assertPreviewFresh({
      claims,
      eventName: plan.eventName,
      eventTimeIso: claims.eventTimeIso,
      metaLeadId: plan.metaLeadId,
      datasetId: plan.currentDatasetId,
      match: { em: match.em, ph: match.ph },
    });

    if (isTransition) {
      const outcome = await enqueueLeadQualityEvent(supabaseAdmin(), {
        accountId,
        flowId,
        runId,
        fromQuality: fromDisplay,
        toQuality: displayValue,
        eventTimeIso: claims.eventTimeIso,
        actorUserId: userId,
        payloadSnapshot: confirmedBody,
        payloadHash: claims.payloadHash,
      });
      if (outcome.enqueued) {
        scheduleCrmDrainSoon({ accountId, eventIds: [outcome.eventId] });
        return NextResponse.json({
          ok: true,
          saved: false,
          queued: true,
          kind: "transition",
          eventId: outcome.eventId,
          deduplicated: outcome.deduplicated,
          delivery: {
            state: "queued",
            kind: "transition",
            eventId: outcome.eventId,
            deduplicated: outcome.deduplicated,
            message: outcome.deduplicated
              ? "Already queued for the current dataset."
              : "Event queued for delivery to Meta.",
          } satisfies DirectSendDelivery,
        });
      }
      return NextResponse.json({
        ok: true,
        saved: false,
        delivery: blocked(outcome.reason),
      });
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
    if (outcome.enqueued) {
      scheduleCrmDrainSoon({ accountId, eventIds: [outcome.eventId] });
      return NextResponse.json({
        ok: true,
        saved: false,
        queued: true,
        kind: "ledger",
        eventId: outcome.eventId,
        deduplicated: outcome.deduplicated,
        delivery: {
          state: "queued",
          kind: "ledger",
          eventId: outcome.eventId,
          deduplicated: outcome.deduplicated,
          message: outcome.deduplicated
            ? "Already queued for the current dataset."
            : "Event queued for delivery to Meta.",
        } satisfies DirectSendDelivery,
      });
    }
    if (outcome.reason === "has_history") {
      // A historical sent row appeared between planning and
      // writing — route through the audited replay path instead
      // of fabricating a parallel history.
      const retry = await enqueueReplay(supabaseAdmin(), {
        accountId,
        originalEventId: outcome.originalEventId,
        actorUserId: userId,
      });
      if (!retry.enqueued) {
        return NextResponse.json({
          ok: true,
          saved: false,
          delivery: blocked(retry.reason),
        });
      }
      scheduleReplayDrainSoon({ accountId, replayIds: [retry.replayId] });
      return NextResponse.json({
        ok: true,
        saved: false,
        queued: true,
        kind: "replay",
        replayId: retry.replayId,
        deduplicated: retry.deduplicated,
        delivery: {
          state: "queued",
          kind: "replay",
          replayId: retry.replayId,
          deduplicated: retry.deduplicated,
          message: retry.deduplicated
            ? "Already queued for the current dataset."
            : "Event queued for delivery to Meta.",
        } satisfies DirectSendDelivery,
      });
    }
    return NextResponse.json({
      ok: true,
      saved: false,
      delivery: blocked(outcome.reason),
    });
  } catch (err) {
    if (err instanceof MetaCrmError && (err.status === 400 || err.status === 409 || err.status === 410)) {
      return NextResponse.json(
        { error: err.message, reason: err.code },
        { status: err.status },
      );
    }
    return toErrorResponse(err);
  }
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
