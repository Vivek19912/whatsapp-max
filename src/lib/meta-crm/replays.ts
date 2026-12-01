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
  isMissingPayloadSnapshotColumn,
  verifyDrainSnapshot,
} from "./feedback";
import {
  CRM_EVENT_SOURCE,
  CRM_LEAD_EVENT_SOURCE,
  buildCrmEventPayload,
  isCrmEventName,
  isCrmRequestBody,
  sendCrmEvent,
  sendCrmRequestBody,
  toCanonicalEventName,
  type CrmRequestBody,
} from "./lead-quality";
import {
  deliveryTypeForKind,
  hashRequestBody,
  issuePreviewTokenForBody,
  prepareDeliveryPreview,
  type DeliveryTypeLabel,
  type PreparedDeliveryPreview,
} from "./delivery-preview";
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
  /**
   * Immutable confirmed request body (migration 190), stored at
   * confirm time. The drain transmits this byte-identically
   * instead of rebuilding. NULL on pre-190 rows (legacy rebuild
   * path) and on rows the query did not select.
   */
  payload_snapshot?: unknown;
  /** SHA-256 over the exact wire bytes of `payload_snapshot`. */
  payload_hash?: string | null;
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
  /**
   * Exact-payload prepare for the confirmation dialog. Present
   * only when eligible: the COMPLETE backend-built request body
   * for the destination dataset plus the signed preview token the
   * confirm endpoint redeems. Never touches Meta.
   */
  payloadPreview: {
    requestBody: CrmRequestBody;
    payloadHash: string;
    previewToken: string;
    deliveryType: DeliveryTypeLabel;
    eventTime: number;
    expiresAt: number;
  } | null;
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
    return { eligible: false, reason: "missing_original", message: "Select a historical event first.", info: null, payloadPreview: null };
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
    return { eligible: false, reason: "missing_original", message: "Historical event not found for this workspace.", info: null, payloadPreview: null };
  }
  const row = original as {
    id?: unknown;
    meta_lead_id?: unknown;
    event_name?: unknown;
    flow_id?: unknown;
    flow_run_id?: unknown;
    from_quality?: unknown;
    to_quality?: unknown;
    event_time?: unknown;
    dataset_id?: unknown;
    sent_at?: unknown;
    status?: unknown;
  };
  if (typeof row.id !== "string" || typeof row.meta_lead_id !== "string") {
    return { eligible: false, reason: "missing_original", message: "Historical event not found for this workspace.", info: null, payloadPreview: null };
  }
  if (row.status !== "sent") {
    return {
      eligible: false,
      reason: "not_sent",
      message: "Only events already sent to Meta can be replayed to a new dataset.",
      info: null,
      payloadPreview: null,
    };
  }
  if (!isCrmEventName(row.event_name) && toCanonicalEventName(row.event_name as string) === null) {
    return { eligible: false, reason: "unmapped", message: "This historical event has no mappable event name.", info: null, payloadPreview: null };
  }
  const canonicalEvent = toCanonicalEventName(row.event_name as string);
  if (!canonicalEvent) {
    return { eligible: false, reason: "unmapped", message: "This historical event has no mappable event name.", info: null, payloadPreview: null };
  }
  if (!row.meta_lead_id.trim()) {
    return { eligible: false, reason: "no_meta_lead", message: "This historical event has no Meta Lead ID to resubmit.", info: null, payloadPreview: null };
  }

  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id) {
    return { eligible: false, reason: "disabled", message: "CRM feedback is disabled or has no dataset configured.", info: null, payloadPreview: null };
  }
  const destination = config.dataset_id;
  if (destination === row.dataset_id) {
    return {
      eligible: false,
      reason: "same_dataset",
      message: "This event was already sent to the currently configured dataset.",
      info: null,
      payloadPreview: null,
    };
  }
  if (!(await isFlowAllowedForCrm(db, args.accountId, typeof row.flow_id === "string" ? row.flow_id : null))) {
    return { eligible: false, reason: "table_not_selected", message: TABLE_NOT_SELECTED_MESSAGE, info: null, payloadPreview: null };
  }
  try {
    await getCrmAccessToken(db, args.accountId);
  } catch {
    return { eligible: false, reason: "no_token", message: "No Meta CRM access token is configured for this workspace.", info: null, payloadPreview: null };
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
      payloadPreview: null,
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
    payloadPreview: await buildReplayPayloadPreview(db, {
      accountId: args.accountId,
      originalEventId: row.id,
      canonicalEvent,
      eventTimeIso: typeof row.event_time === "string" ? row.event_time : "",
      metaLeadId: row.meta_lead_id,
      destinationDatasetId: destination,
      runId: typeof row.flow_run_id === "string" ? row.flow_run_id : "",
    }),
  };
}

/**
 * Build the exact cross-dataset payload preview for one replay:
 * the ORIGINAL occurrence timestamp (preserved, never refreshed)
 * with the destination dataset and current match hashes — the
 * same inputs the drain transmits. Read-only.
 */
async function buildReplayPayloadPreview(
  db: SupabaseClient,
  args: {
    accountId: string;
    originalEventId: string;
    canonicalEvent: string;
    eventTimeIso: string;
    metaLeadId: string;
    destinationDatasetId: string;
    runId: string;
  },
): Promise<ReplayEligibility["payloadPreview"]> {
  try {
    const match = await resolveLeadMatchHashes(db, { accountId: args.accountId, runId: args.runId });
    const prepared = prepareDeliveryPreview({
      kind: "replay",
      accountId: args.accountId,
      datasetId: args.destinationDatasetId,
      eventName: args.canonicalEvent as CrmRequestBody["data"][number]["event_name"],
      eventTimeIso: args.eventTimeIso,
      metaLeadId: args.metaLeadId,
      match: { em: match.em, ph: match.ph },
      originalEventId: args.originalEventId,
    });
    return {
      requestBody: prepared.requestBody,
      payloadHash: prepared.payloadHash,
      previewToken: prepared.previewToken,
      deliveryType: deliveryTypeForKind("replay"),
      eventTime: prepared.eventTime,
      expiresAt: prepared.expiresAt,
    };
  } catch {
    // Match resolution or builder failures must not fail the
    // eligibility read: the confirm path re-validates strictly.
    return null;
  }
}

export interface EnqueueReplayArgs {
  accountId: string;
  originalEventId: string;
  actorUserId: string | null;
  /**
   * Confirmed exact-payload snapshot (from a verified preview
   * token). Persisted on the fresh replay row so the drain
   * transmits the previewed bytes identically. Omitted for
   * legacy callers (drain rebuilds as before).
   */
  payloadSnapshot?: CrmRequestBody | null;
  /** SHA-256 over the exact wire bytes of `payloadSnapshot`. */
  payloadHash?: string | null;
}

/**
 * Persist the confirmed exact-payload snapshot on a freshly
 * created replay row. Best-effort on pre-190 databases (missing
 * columns → the drain uses the legacy rebuild path); any other
 * failure throws.
 */
export async function persistReplayPayloadSnapshot(
  db: SupabaseClient,
  args: { replayId: string; accountId: string; payloadSnapshot: CrmRequestBody; payloadHash: string },
): Promise<void> {
  try {
    const { error } = await db
      .from("meta_crm_replays")
      .update({
        payload_snapshot: args.payloadSnapshot as never,
        payload_hash: args.payloadHash,
        updated_at: new Date().toISOString(),
      })
      .eq("id", args.replayId)
      .eq("account_id", args.accountId);
    if (error) throw error;
  } catch (err) {
    if (isMissingPayloadSnapshotColumn(err)) return;
    throw err;
  }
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
    const replayId = (data as { id: string }).id;
    if (args.payloadSnapshot && args.payloadHash) {
      await persistReplayPayloadSnapshot(db, {
        replayId,
        accountId: args.accountId,
        payloadSnapshot: args.payloadSnapshot,
        payloadHash: args.payloadHash,
      });
    }
    return { enqueued: true, replayId, deduplicated: false };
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
        // Exact-payload delivery: a confirmed snapshot (stored at
        // preview-confirm time) is transmitted byte-identically —
        // never rebuilt. Legacy rows (NULL snapshot) rebuild
        // deterministically from the pinned destination + original
        // occurrence + current match hashes, exactly as before.
        // The verdict accepts canonical hashes and (read-only,
        // for pre-fix rows) legacy order-sensitive hashes.
        const verdict = verifyDrainSnapshot(row);
        if (verdict.ok === false && verdict.reason !== "no_snapshot") {
          throw new MetaCrmError({
            code: "invalid_input",
            message:
              verdict.reason === "schema"
                ? `The stored confirmed payload failed validation (${verdict.detail}) and cannot be submitted.`
                : verdict.reason === "row_mismatch"
                  ? `The stored confirmed payload does not belong to this delivery (${verdict.detail}) and cannot be submitted.`
                  : "The stored confirmed payload does not match its recorded hash and cannot be submitted.",
            status: 400,
          });
        }
        if (verdict.ok) {
          ({ response } = await sendCrmRequestBody({
            datasetId: destination,
            accessToken: token,
            requestBody: verdict.requestBody,
            fetchImpl: opts.fetchImpl ?? fetch,
          }));
        } else {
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
        }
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

export interface RetryReplayPreview extends PreparedDeliveryPreview {
  sendable: boolean;
  reason: string | null;
  message: string;
  replayId: string;
  eventName: string | null;
  destinationDatasetId: string | null;
  occurrenceTimeIso: string | null;
}

/**
 * Read-only prepare for retrying one failed/skipped replay row:
 * returns the exact payload that WOULD be resent (a stored
 * confirmed snapshot when present, else the deterministic
 * rebuild) plus a signed token. Never writes, never touches
 * Meta.
 */
export async function getRetryReplayPreview(
  db: SupabaseClient,
  args: { accountId: string; replayId: string },
): Promise<RetryReplayPreview> {
  const notFound = (message: string, reason = "missing_row"): RetryReplayPreview => ({
    sendable: false,
    reason,
    message,
    replayId: args.replayId,
    eventName: null,
    destinationDatasetId: null,
    occurrenceTimeIso: null,
    requestBody: { data: [] as never },
    payloadHash: "",
    previewToken: "",
    eventTime: 0,
    expiresAt: 0,
  });
  const { data, error } = await db
    .from("meta_crm_replays")
    .select("id, event_name, event_time, meta_lead_id, destination_dataset_id, status, flow_run_id, payload_snapshot, payload_hash")
    .eq("id", args.replayId)
    .eq("account_id", args.accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    id?: unknown;
    event_name?: unknown;
    event_time?: unknown;
    meta_lead_id?: unknown;
    destination_dataset_id?: unknown;
    status?: unknown;
    flow_run_id?: unknown;
    payload_snapshot?: unknown;
  } | null;
  if (!row || typeof row.id !== "string") return notFound("Replay not found for this workspace.");
  if (row.status !== "failed" && row.status !== "skipped") {
    return { ...notFound("Only failed or skipped replays can be retried.", "not_retryable"), replayId: row.id };
  }
  if (
    typeof row.event_name !== "string" ||
    typeof row.meta_lead_id !== "string" ||
    typeof row.destination_dataset_id !== "string" ||
    typeof row.event_time !== "string"
  ) {
    return { ...notFound("This replay row is incomplete and cannot be retried.", "invalid_row"), replayId: row.id };
  }
  const canonical = toCanonicalEventName(row.event_name);
  if (!canonical) {
    return { ...notFound("This replay has no mappable event name.", "unmapped"), replayId: row.id };
  }
  const stored = row.payload_snapshot;
  if (stored !== null && stored !== undefined && isCrmRequestBody(stored)) {
    const storedHash = hashRequestBody(stored);
    const body = stored.data[0];
    const matchEm = Array.isArray(body.user_data.em) ? body.user_data.em.filter((s): s is string => typeof s === "string") : [];
    const matchPh = Array.isArray(body.user_data.ph) ? body.user_data.ph.filter((s): s is string => typeof s === "string") : [];
    const { previewToken, expiresAt } = issuePreviewTokenForBody({
      kind: "retry-replay",
      accountId: args.accountId,
      datasetId: row.destination_dataset_id,
      eventName: canonical,
      eventTimeIso: row.event_time,
      metaLeadId: row.meta_lead_id,
      matchEm,
      matchPh,
      payloadHash: storedHash,
      eventTime: body.event_time,
      rowId: row.id,
    });
    return {
      sendable: true,
      reason: null,
      message: "Ready to retry this replay with the exact confirmed payload.",
      replayId: row.id,
      eventName: canonical,
      destinationDatasetId: row.destination_dataset_id,
      occurrenceTimeIso: row.event_time,
      requestBody: stored,
      payloadHash: storedHash,
      previewToken,
      eventTime: body.event_time,
      expiresAt,
    };
  }
  const match = await resolveLeadMatchHashes(db, {
    accountId: args.accountId,
    runId: typeof row.flow_run_id === "string" ? row.flow_run_id : "",
  });
  const prepared = prepareDeliveryPreview({
    kind: "retry-replay",
    accountId: args.accountId,
    datasetId: row.destination_dataset_id,
    eventName: canonical,
    eventTimeIso: row.event_time,
    metaLeadId: row.meta_lead_id,
    match: { em: match.em, ph: match.ph },
    rowId: row.id,
  });
  return {
    sendable: true,
    reason: null,
    message: "Ready to retry this replay with the exact payload below.",
    replayId: row.id,
    eventName: canonical,
    destinationDatasetId: row.destination_dataset_id,
    occurrenceTimeIso: row.event_time,
    requestBody: prepared.requestBody,
    payloadHash: prepared.payloadHash,
    previewToken: prepared.previewToken,
    eventTime: prepared.eventTime,
    expiresAt: prepared.expiresAt,
  };
}
