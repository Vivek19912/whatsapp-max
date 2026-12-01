// ============================================================
// Meta CRM historical replay — one sent event, one new dataset.
//
// A sent event is bound to the dataset it was delivered to. When
// an account switches datasets, the old rows must NOT be
// reinterpreted as delivered to the new one, and the live outbox
// must NOT silently resend history. A replay is an explicit,
// administrator-confirmed submission of a SINGLE historical event
// to the account's CURRENT dataset, recorded in its own ledger
// (`meta_crm_replays`) so the original history — and its claims —
// stays byte-identical.
//
// Identity: one replay per (original_event_id,
// destination_dataset_id). Different destinations are independent
// delivery identities; repeats to the same destination collapse
// to the recorded replay. No bulk replay, no backfill, no
// automatic enqueue anywhere in this module.
//
// The worker always sends to the PINNED destination_dataset_id on
// the replay row — never the account's live configuration — with
// the owning account's dedicated CRM token. Acceptance requires
// an explicit `events_received >= 1` in Meta's response, above
// and beyond the shared sender's success contract.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  CRM_DRAIN_LIMIT,
  CRM_MAX_ATTEMPTS,
  TABLE_NOT_SELECTED_MESSAGE,
  crmRetryDelayMs,
  getCrmAccessToken,
  getCrmFeedbackConfig,
  isFlowAllowedForCrm,
} from "./feedback";
import {
  CRM_EVENT_SOURCE,
  CRM_LEAD_EVENT_SOURCE,
  buildCrmEventPayload,
  isCrmEventName,
  sendCrmEvent,
  toCanonicalEventName,
} from "./lead-quality";
import { resolveLeadMatchHashes } from "./matching";
import { MetaCrmError } from "./datasets";
import { isUniqueViolation } from "./store";
import {
  CANONICAL_EVENTS_STORAGE_MISSING_MESSAGE,
  isMissingCanonicalEventNames,
} from "./feedback";

export type ReplayStatus = "pending" | "sent" | "failed" | "skipped";

export interface ReplayRow {
  id: string;
  original_event_id: string;
  account_id: string;
  flow_id: string | null;
  flow_run_id: string | null;
  submission_id: string | null;
  meta_lead_id: string;
  event_name: string;
  from_quality: string;
  to_quality: string;
  event_time: string;
  original_dataset_id: string;
  destination_dataset_id: string;
  status: ReplayStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  meta_response: unknown;
  next_retry_at: string;
  sent_at: string | null;
  requested_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReplayInfo {
  replayId: string | null;
  originalEventId: string;
  eventName: string;
  fromQuality: string;
  toQuality: string;
  eventTime: string;
  metaLeadId: string;
  originalDatasetId: string;
  destinationDatasetId: string;
  originalStatus: string;
  originalSentAt: string | null;
  status: ReplayStatus | null;
  sentAt: string | null;
}

export interface ReplayEligibility {
  eligible: boolean;
  reason: string | null;
  message: string;
  info: ReplayInfo | null;
}

export type EnqueueReplayOutcome =
  | { enqueued: true; replayId: string; deduplicated: boolean }
  | {
      enqueued: false;
      reason:
        | "unchanged"
        | "unmapped"
        | "disabled"
        | "no_token"
        | "not_sent"
        | "same_dataset"
        | "already_sent"
        | "table_not_selected"
        | "no_meta_lead"
        | "missing_original";
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asReplayStatus(v: unknown): ReplayStatus | null {
  return v === "pending" || v === "sent" || v === "failed" || v === "skipped" ? v : null;
}

/**
 * Read-only eligibility + confirmation preview for replaying one
 * historical sent event to the account's current dataset. Never
 * writes, never touches Meta.
 */
export async function getReplayEligibility(
  db: SupabaseClient,
  args: { accountId: string; originalEventId: string },
): Promise<ReplayEligibility> {
  const originalId = args.originalEventId.trim();
  if (!originalId) {
    return { eligible: false, reason: "missing_original", message: "Select a historical event first.", info: null };
  }

  const { data: original, error: origErr } = await db
    .from("meta_crm_events")
    .select(
      "id, account_id, flow_id, flow_run_id, submission_id, meta_lead_id, event_name, from_quality, to_quality, event_time, dataset_id, status, sent_at, created_at",
    )
    .eq("id", originalId)
    .eq("account_id", args.accountId)
    .maybeSingle();
  if (origErr) throw origErr;
  if (!original || !isRecord(original)) {
    return { eligible: false, reason: "missing_original", message: "Historical event not found for this workspace.", info: null };
  }
  const row = original as {
    id?: unknown;
    meta_lead_id?: unknown;
    event_name?: unknown;
    flow_id?: unknown;
    from_quality?: unknown;
    to_quality?: unknown;
    event_time?: unknown;
    dataset_id?: unknown;
    sent_at?: unknown;
    status?: unknown;
  };
  if (typeof row.id !== "string" || typeof row.meta_lead_id !== "string") {
    return { eligible: false, reason: "missing_original", message: "Historical event not found for this workspace.", info: null };
  }
  if (row.status !== "sent") {
    return {
      eligible: false,
      reason: "not_sent",
      message: "Only events already sent to Meta can be replayed to a new dataset.",
      info: null,
    };
  }
  if (!isCrmEventName(row.event_name) && toCanonicalEventName(row.event_name as string) === null) {
    return { eligible: false, reason: "unmapped", message: "This historical event has no mappable event name.", info: null };
  }
  const canonicalEvent = toCanonicalEventName(row.event_name as string);
  if (!canonicalEvent) {
    return { eligible: false, reason: "unmapped", message: "This historical event has no mappable event name.", info: null };
  }
  if (!row.meta_lead_id.trim()) {
    return { eligible: false, reason: "no_meta_lead", message: "This historical event has no Meta Lead ID to resubmit.", info: null };
  }

  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id) {
    return { eligible: false, reason: "disabled", message: "CRM feedback is disabled or has no dataset configured.", info: null };
  }
  const destination = config.dataset_id;
  if (destination === row.dataset_id) {
    return {
      eligible: false,
      reason: "same_dataset",
      message: "This event was already sent to the currently configured dataset.",
      info: null,
    };
  }
  if (!(await isFlowAllowedForCrm(db, args.accountId, typeof row.flow_id === "string" ? row.flow_id : null))) {
    return { eligible: false, reason: "table_not_selected", message: TABLE_NOT_SELECTED_MESSAGE, info: null };
  }
  try {
    await getCrmAccessToken(db, args.accountId);
  } catch {
    return { eligible: false, reason: "no_token", message: "No Meta CRM access token is configured for this workspace.", info: null };
  }

  const { data: existing } = await db
    .from("meta_crm_replays")
    .select("id, status, sent_at")
    .eq("original_event_id", row.id)
    .eq("destination_dataset_id", destination)
    .eq("account_id", args.accountId)
    .maybeSingle();
  const prior = (existing ?? null) as { id?: unknown; status?: unknown; sent_at?: unknown } | null;
  const priorStatus = typeof prior?.status === "string" ? prior.status : null;
  if (prior && typeof prior.id === "string" && priorStatus === "sent") {
    return {
      eligible: false,
      reason: "already_sent",
      message: "This event was already submitted to the current dataset.",
      info: {
        replayId: prior.id,
        originalEventId: row.id,
        eventName: canonicalEvent,
        fromQuality: typeof row.from_quality === "string" ? row.from_quality : "",
        toQuality: typeof row.to_quality === "string" ? row.to_quality : "",
        eventTime: typeof row.event_time === "string" ? row.event_time : "",
        metaLeadId: row.meta_lead_id,
        originalDatasetId: typeof row.dataset_id === "string" ? row.dataset_id : "",
        destinationDatasetId: destination,
        originalStatus: "sent",
        originalSentAt: typeof row.sent_at === "string" ? row.sent_at : null,
        status: "sent",
        sentAt: typeof prior.sent_at === "string" ? prior.sent_at : null,
      },
    };
  }

  return {
    eligible: true,
    reason: null,
    message: "Ready to submit this historical event to the current dataset.",
    info: {
      replayId: prior && typeof prior.id === "string" ? prior.id : null,
      originalEventId: row.id,
      eventName: canonicalEvent,
      fromQuality: typeof row.from_quality === "string" ? row.from_quality : "",
      toQuality: typeof row.to_quality === "string" ? row.to_quality : "",
      eventTime: typeof row.event_time === "string" ? row.event_time : "",
      metaLeadId: row.meta_lead_id,
      originalDatasetId: typeof row.dataset_id === "string" ? row.dataset_id : "",
      destinationDatasetId: destination,
      originalStatus: "sent",
      originalSentAt: typeof row.sent_at === "string" ? row.sent_at : null,
      status: asReplayStatus(priorStatus),
      sentAt: typeof prior?.sent_at === "string" ? (prior.sent_at as string) : null,
    },
  };
}

export interface EnqueueReplayArgs {
  accountId: string;
  originalEventId: string;
  actorUserId: string | null;
}

/**
 * Create the replay record for one historical sent event to the
 * account's current dataset. Pins the destination at creation;
 * the worker never re-reads live config for routing. Repeats
 * collapse to the recorded replay (same unique key), never a
 * second submission. Does not send — the drain transmits.
 */
export async function enqueueReplay(
  db: SupabaseClient,
  args: EnqueueReplayArgs,
): Promise<EnqueueReplayOutcome> {
  const check = await getReplayEligibility(db, {
    accountId: args.accountId,
    originalEventId: args.originalEventId,
  });
  if (!check.eligible || !check.info) {
    const reason = (check.reason ?? "missing_original") as Extract<
      EnqueueReplayOutcome,
      { enqueued: false }
    >["reason"];
    return { enqueued: false, reason };
  }
  const info = check.info;

  // A non-sent replay already tracks this destination: requeue it
  // when it previously failed/skipped (mirrors the event retry
  // route); a sent one is already blocked above.
  if (info.replayId && info.status && info.status !== "sent") {
    const { error: resetErr } = await db
      .from("meta_crm_replays")
      .update({
        status: "pending",
        attempts: 0,
        last_error: null,
        next_retry_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", info.replayId)
      .eq("account_id", args.accountId);
    if (resetErr) throw resetErr;
    return { enqueued: true, replayId: info.replayId, deduplicated: true };
  }

  const { data: original } = await db
    .from("meta_crm_events")
    .select("flow_id, flow_run_id, submission_id")
    .eq("id", info.originalEventId)
    .eq("account_id", args.accountId)
    .maybeSingle();
  const orig = (original ?? {}) as { flow_id?: unknown; flow_run_id?: unknown; submission_id?: unknown };

  const { data, error } = await db
    .from("meta_crm_replays")
    .insert({
      original_event_id: info.originalEventId,
      account_id: args.accountId,
      flow_id: typeof orig.flow_id === "string" ? orig.flow_id : null,
      flow_run_id: typeof orig.flow_run_id === "string" ? orig.flow_run_id : null,
      submission_id: typeof orig.submission_id === "string" ? orig.submission_id : null,
      meta_lead_id: info.metaLeadId,
      event_name: info.eventName,
      from_quality: info.fromQuality,
      to_quality: info.toQuality,
      event_time: info.eventTime,
      original_dataset_id: info.originalDatasetId,
      destination_dataset_id: info.destinationDatasetId,
      requested_by: args.actorUserId,
    })
    .select("id")
    .single();
  if (!error && data) {
    return { enqueued: true, replayId: (data as { id: string }).id, deduplicated: false };
  }
  if (error && isUniqueViolation(error)) {
    const { data: existing } = await db
      .from("meta_crm_replays")
      .select("id, status")
      .eq("original_event_id", info.originalEventId)
      .eq("destination_dataset_id", info.destinationDatasetId)
      .eq("account_id", args.accountId)
      .maybeSingle();
    const row = (existing ?? null) as { id?: unknown; status?: unknown } | null;
    if (row && typeof row.id === "string") {
      const st = asReplayStatus(row.status);
      if (st && st !== "sent") {
        await db
          .from("meta_crm_replays")
          .update({
            status: "pending",
            attempts: 0,
            last_error: null,
            next_retry_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id)
          .eq("account_id", args.accountId);
      }
      return { enqueued: true, replayId: row.id, deduplicated: true };
    }
  }
  if (isMissingCanonicalEventNames(error)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: CANONICAL_EVENTS_STORAGE_MISSING_MESSAGE,
      status: 400,
    });
  }
  throw error ?? new Error("Failed to enqueue dataset replay.");
}

export interface ReplayDrainResult {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
}

async function failReplayRow(
  db: SupabaseClient,
  row: ReplayRow,
  message: string,
  retryable: boolean,
): Promise<void> {
  const attempt = row.attempts + 1;
  const willRetry = retryable && attempt < Math.min(row.max_attempts || CRM_MAX_ATTEMPTS, 32);
  await db
    .from("meta_crm_replays")
    .update({
      status: willRetry ? "pending" : "failed",
      attempts: attempt,
      last_error: message.slice(0, 500),
      next_retry_at: new Date(Date.now() + crmRetryDelayMs(attempt)).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id);
}

/**
 * Send due pending replays. Per-row isolated. The destination
 * dataset is ALWAYS the row's pinned destination_dataset_id —
 * never the account's live configuration — and the token is
 * always the owning account's dedicated CRM token. Original
 * ledger rows and claims are never touched. Acceptance requires
 * an explicit `events_received >= 1` in Meta's response, above
 * and beyond the shared sender's success contract.
 */
export async function drainReplayQueue(
  db: SupabaseClient,
  opts: { limit?: number; onlyAccountId?: string; fetchImpl?: typeof fetch; replayIds?: string[] } = {},
): Promise<ReplayDrainResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? CRM_DRAIN_LIMIT, 100));
  const out: ReplayDrainResult = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
  let query = db
    .from("meta_crm_replays")
    .select("*")
    .eq("status", "pending")
    .lte("next_retry_at", new Date().toISOString())
    .order("next_retry_at", { ascending: true })
    .limit(limit);
  if (opts.onlyAccountId) query = query.eq("account_id", opts.onlyAccountId);
  if (opts.replayIds && opts.replayIds.length > 0) {
    query = query.in("id", opts.replayIds.slice(0, 100));
  }
  const { data, error } = await query;
  if (error) throw error;
  const rows = ((data ?? []) as ReplayRow[]).filter((r) => typeof r.id === "string");
  if (rows.length === 0) return out;

  for (const row of rows) {
    out.attempted += 1;
    try {
      const config = await getCrmFeedbackConfig(db, row.account_id);
      if (!config || !config.enabled) {
        await db
          .from("meta_crm_replays")
          .update({
            status: "skipped",
            last_error: "CRM feedback disabled or unconfigured at send time.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      const destination = typeof row.destination_dataset_id === "string" ? row.destination_dataset_id.trim() : "";
      if (!destination) {
        await db
          .from("meta_crm_replays")
          .update({
            status: "skipped",
            last_error: "Replay has no pinned destination dataset.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      if (!(await isFlowAllowedForCrm(db, row.account_id, typeof row.flow_id === "string" ? row.flow_id : null))) {
        await db
          .from("meta_crm_replays")
          .update({
            status: "skipped",
            last_error: TABLE_NOT_SELECTED_MESSAGE,
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      let token: string;
      try {
        token = await getCrmAccessToken(db, row.account_id);
      } catch (err) {
        if (err instanceof MetaCrmError && err.code === "invalid_input") {
          await db
            .from("meta_crm_replays")
            .update({
              status: "skipped",
              last_error: err.message.slice(0, 500),
              updated_at: new Date().toISOString(),
            })
            .eq("id", row.id);
          out.skipped += 1;
          continue;
        }
        throw err;
      }

      let match: { em: string[]; ph: string[] } = { em: [], ph: [] };
      try {
        const resolved = await resolveLeadMatchHashes(db, {
          accountId: row.account_id,
          runId: typeof row.flow_run_id === "string" ? row.flow_run_id : "",
        });
        match = { em: resolved.em, ph: resolved.ph };
      } catch {
        match = { em: [], ph: [] };
      }

      let response: unknown = null;
      try {
        const canonical = toCanonicalEventName(row.event_name);
        if (!canonical) {
          await db
            .from("meta_crm_replays")
            .update({
              status: "skipped",
              last_error: "Historical event has no canonical equivalent and cannot be submitted.",
              updated_at: new Date().toISOString(),
            })
            .eq("id", row.id);
          out.skipped += 1;
          continue;
        }
        const payload = buildCrmEventPayload({
          eventName: canonical,
          eventTimeIso: row.event_time,
          metaLeadId: row.meta_lead_id,
          match,
        });
        if (payload.custom_data.lead_event_source !== CRM_LEAD_EVENT_SOURCE || payload.custom_data.event_source !== CRM_EVENT_SOURCE) {
          throw new MetaCrmError({ code: "invalid_input", message: "Replay payload branding mismatch.", status: 400 });
        }
        ({ response } = await sendCrmEvent({
          datasetId: destination,
          accessToken: token,
          payload,
          fetchImpl: opts.fetchImpl ?? fetch,
        }));
      } catch (err) {
        if (err instanceof MetaCrmError) {
          if (err.code === "invalid_input") {
            await db
              .from("meta_crm_replays")
              .update({
                status: "skipped",
                last_error: err.message,
                updated_at: new Date().toISOString(),
              })
              .eq("id", row.id);
            out.skipped += 1;
            continue;
          }
          await failReplayRow(db, row, err.message, true);
          out.failed += 1;
          continue;
        }
        throw err;
      }

      const received = (response as { events_received?: unknown } | null)?.events_received;
      if (typeof received !== "number" || received < 1) {
        await failReplayRow(db, row, "Meta reported zero events received for this replay.", true);
        out.failed += 1;
        continue;
      }

      await db
        .from("meta_crm_replays")
        .update({
          status: "sent",
          attempts: row.attempts + 1,
          last_error: null,
          meta_response: (response ?? null) as never,
          sent_at: new Date().toISOString(),
          next_retry_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", row.id);
      await db
        .from("meta_crm_config")
        .update({ last_event_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("account_id", row.account_id);
      out.sent += 1;
    } catch (err) {
      console.error(
        "[meta-crm] replay drain row failed:",
        err instanceof Error ? err.message : err,
      );
      try {
        await failReplayRow(db, row, "Unexpected replay delivery error.", true);
      } catch {
        // Best-effort only; the next sweep retries.
      }
      out.failed += 1;
    }
  }
  return out;
}
