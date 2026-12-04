// ============================================================
// Meta CRM feedback — manual-send preview assembly.
//
// Single shared source for the "Send to Meta" flow: both the
// preview endpoint (GET .../preview) and the manual send endpoint
// (POST .../manual-send) assemble state through
// `assembleLeadQualityPreview`. The send path re-assembles from
// live DB state and compares preview ids, so a preview can never
// be replayed after the status, dataset, or lead changed.
//
// Selecting or clearing a Lead Quality status NEVER sends — it
// only stores the value (see the workspace-values route, which
// deliberately contains no CRM hook). Delivery happens solely via
// the explicit send endpoint, which enqueues through the existing
// durable outbox (`enqueueLeadQualityEvent`) and its
// retry/dedup/ledger machinery. Retired CAPI stays untouched.
//
// Privacy: no tokens appear in results, errors, or logs.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getAccountInitialEventName, getCrmAccessToken, getCrmFeedbackConfig, isFlowAllowedForCrm, TABLE_NOT_SELECTED_MESSAGE } from "./feedback";
import { MetaCrmError } from "./datasets";
import {
  LEAD_QUALITY_DEFAULT_VALUE,
  LEAD_QUALITY_OPTIONS,
  buildCrmEventPayload,
  buildCrmRequestBody,
  buildLeadQualityPreviewId,
  isCrmEventName,
  isCrmRequestBody,
  isSafeJsonInteger,
  leadQualityToEvent,
  normalizeInitialEventName,
  toCanonicalEventName,
  validateMetaLeadId,
  type CrmEventName,
  type CrmEventPayload,
  type CrmRequestBody,
} from "./lead-quality";
import {
  assertPreviewFresh,
  hashRequestBody,
  issuePreviewTokenForBody,
  prepareDeliveryPreview,
  verifyDeliveryPreviewToken,
  type PreparedDeliveryPreview,
  type PreviewTokenClaims,
} from "./delivery-preview";
import { resolveLeadMatchHashes } from "./matching";

/** Machine-readable gate when a preview is not sendable. */
export type LeadQualitySendGate =
  | "no_column"
  | "unmapped"
  | "no_meta_lead"
  | "disabled"
  | "table_not_selected"
  | "no_token"
  | "invalid_lead_id"
  | "invalid_timestamp";

export interface LeadQualityLedgerSnapshot {
  id: string;
  eventName: string;
  /** Actual occurrence time delivered (Unix seconds, as sent). */
  eventTime: number | null;
  status: string;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface LeadQualityPreview {
  /** True when the Send button may be offered. */
  sendable: boolean;
  /** Machine gate when sendable is false. */
  reason: LeadQualitySendGate | null;
  /** Human explanation (gating reason or send summary). */
  message: string;
  flowId: string;
  runId: string;
  /** Effective display status (stored value or the Lead default). */
  status: string;
  /** Explicitly stored value; null when showing the Lead default. */
  stored: string | null;
  eventName: CrmEventName | null;
  datasetId: string | null;
  /** Exact Meta Lead ID digits (un-hashed, matched verbatim). */
  metaLeadId: string | null;
  /**
   * Stage-change (occurrence) time: the stored status-change moment
   * (quality cell update), or the lead creation time for the
   * initial stage. This exact instant is delivered as event_time —
   * never the send moment, never refreshed on retry.
   */
  occurrenceTimeIso: string | null;
  /** Server-generated staleness fingerprint; null when not sendable. */
  previewId: string | null;
  /** The event object from the REAL builder (never invented). */
  payload: CrmEventPayload | null;
  /**
   * The COMPLETE outgoing JSON request body (`{ data: [...] }`),
   * built by the same shared constructor the send path uses.
   */
  requestBody: CrmRequestBody | null;
  /** Non-blocking validation notes (shown in the drawer). */
  warnings: string[];
  /** Whether hashed match identifiers are included (never raw data). */
  matchInfo: { hasEmail: boolean; hasPhone: boolean };
  /** Latest ledger row for this lead (any event), if one exists. */
  lastEvent: LeadQualityLedgerSnapshot | null;
}

export const LEAD_QUALITY_EVENT_TIME_NOTE =
  "event_time is the stage-change (occurrence) time — the moment the status was saved, or the lead creation time for the initial Lead stage — not the moment you press Send. Retries reuse the same occurrence time.";
export const LEAD_QUALITY_EVENT_ID_NOTE =
  "LeadFix intentionally omits event_id from the Meta payload; duplicates are prevented before sending by the delivery ledger (one row per status transition), and retries resend the stored occurrence unchanged.";

/**
 * Assemble the send preview from live DB state. Pure reads — never
 * writes, never touches Meta. `db` should be the caller's
 * RLS-scoped client; every query is account-scoped.
 *
 * `overrideToQuality` previews an UNSAVED would-be status (the
 * transition confirm flow): the status-dependent gates, occurrence
 * (fixed at preview time), match hashes, and payload are computed
 * for the candidate value without writing anything, so the user
 * can confirm the exact payload before the save+enqueue happens.
 * `stored` still reports the currently saved value for the drift
 * check on confirm.
 */
export async function assembleLeadQualityPreview(
  db: SupabaseClient,
  args: { accountId: string; flowId: string; runId: string; nowIso?: string; overrideToQuality?: string | null },
): Promise<LeadQualityPreview> {
  const nowIso = args.nowIso ?? new Date().toISOString();

  // Run must belong to this account + flow (tenant isolation, same
  // rule as the workspace-values save path). NOTE: flow_runs has NO
  // created_at column — only started_at/last_advanced_at/ended_at.
  // Selecting a non-existent column makes PostgREST fail the whole
  // preview with a 500, so started_at is the run-level fallback.
  const { data: run, error: runErr } = await db
    .from("flow_runs")
    .select("id, started_at")
    .eq("id", args.runId)
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId)
    .maybeSingle();
  if (runErr) throw runErr;
  if (!run) {
    throw Object.assign(new Error("Run not found."), { status: 404 });
  }

  // The Lead Quality column for this flow (case-insensitive, same
  // rule as the save path).
  const { data: field, error: fieldErr } = await db
    .from("workspace_fields")
    .select("id")
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId)
    .ilike("name", "Lead Quality")
    .maybeSingle();
  if (fieldErr) throw fieldErr;
  if (!field) {
    return {
      sendable: false,
      reason: "no_column",
      message: "This table has no Lead Quality column, so there is nothing to send.",
      flowId: args.flowId,
      runId: args.runId,
      status: LEAD_QUALITY_DEFAULT_VALUE,
      stored: null,
      eventName: null,
      datasetId: null,
      metaLeadId: null,
      occurrenceTimeIso: null,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: null,
    };
  }
  const fieldId = (field as { id: string }).id;

  // Only Meta Instant Form leads carry the original Meta Lead ID.
  // meta_created_time is the TRUE lead creation instant (used for
  // the initial stage occurrence); created_at is the ingestion
  // fallback. Read it here so every path below shares it.
  const { data: sub, error: subErr } = await db
    .from("meta_lead_submissions")
    .select("meta_lead_id, meta_created_time, created_at")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (subErr) throw subErr;
  const submission = sub as {
    meta_lead_id: string;
    meta_created_time: string | null;
    created_at: string;
  } | null;
  const metaLeadId = submission?.meta_lead_id?.trim() ?? "";
  // Fallback chain for the initial-stage occurrence: the TRUE Meta
  // creation instant, then ingestion time, then the run start.
  // (flow_runs.created_at does NOT exist — see the run query above.)
  const runStartedAt = (run as { started_at?: string }).started_at ?? null;
  const leadCreationIso =
    submission?.meta_created_time ?? submission?.created_at ?? runStartedAt ?? nowIso;

  const unmapped = (
    message: string,
    status: string,
    stored: string | null,
    eventName: CrmEventName | null,
  ): LeadQualityPreview => ({
    sendable: false,
    reason: "unmapped",
    message,
    flowId: args.flowId,
    runId: args.runId,
    status,
    stored,
    eventName,
    datasetId: null,
    metaLeadId: metaLeadId || null,
    occurrenceTimeIso: null,
    previewId: null,
    payload: null,
    requestBody: null,
    warnings: [],
    matchInfo: { hasEmail: false, hasPhone: false },
    lastEvent: null,
  });

  const { data: valueRow, error: valueErr } = await db
    .from("workspace_values")
    .select("value_text, updated_at")
    .eq("account_id", args.accountId)
    .eq("field_id", fieldId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (valueErr) throw valueErr;
  const value = valueRow as { value_text: string | null; updated_at: string } | null;
  const stored = value?.value_text ?? null;
  const override =
    typeof args.overrideToQuality === "string" && args.overrideToQuality.trim() !== ""
      ? args.overrideToQuality.trim()
      : null;
  // Unsaved candidate (transition preview): validated against the
  // same canonical options as the save path, so only genuinely
  // selectable values can ever be previewed.
  if (override !== null && !(LEAD_QUALITY_OPTIONS as readonly string[]).includes(override)) {
    const p = unmapped(
      `“${override}” is not a Meta CRM status, so it can never be sent. Pick one of the Lead Quality options.`,
      override,
      stored,
      null,
    );
    p.lastEvent = await readLastEvent(db, args.accountId, args.runId);
    return p;
  }
  const status = override ?? stored ?? LEAD_QUALITY_DEFAULT_VALUE;

  const eventName = leadQualityToEvent(status);
  if (!eventName) {
    const p = unmapped(
      `“${status}” is not a Meta CRM status, so it can never be sent. Pick one of the Lead Quality options.`,
      status,
      stored,
      null,
    );
    p.lastEvent = await readLastEvent(db, args.accountId, args.runId);
    return p;
  }

  if (!metaLeadId) {
    return {
      sendable: false,
      reason: "no_meta_lead",
      message: "This lead did not come from a Meta Instant Form, so there is no Meta Lead ID to send.",
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: null,
      metaLeadId: null,
      occurrenceTimeIso: null,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  // Hard gate: the identifier must be digits-only and bounded.
  // Anything else (internal ids, form ids, garbage) is rejected —
  // never coerced, never hashed, never substituted.
  let leadDigits: string;
  try {
    leadDigits = validateMetaLeadId(metaLeadId);
  } catch {
    return {
      sendable: false,
      reason: "invalid_lead_id",
      message:
        "The stored Meta Lead ID is not a valid numeric identifier, so sending is blocked. Fix the lead record before sending.",
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: null,
      metaLeadId,
      occurrenceTimeIso: null,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  // Occurrence (stage-change) time: the stored status-change moment
  // (the value row's update instant, maintained by the DB trigger),
  // or the lead creation time for the initial, never-saved stage.
  // For an unsaved candidate the occurrence is fixed at preview
  // time and pinned by the preview token through confirm — never
  // the send moment, never refreshed on retry.
  const occurrenceTimeIso = override !== null ? nowIso : (value?.updated_at ?? leadCreationIso);

  // Hard gate: future occurrences are rejected (clock skew beyond
  // the builder tolerance can never be delivered).
  if (Date.parse(occurrenceTimeIso) > Date.parse(nowIso) + 5 * 60_000) {
    return {
      sendable: false,
      reason: "invalid_timestamp",
      message:
        "The status-change time is in the future, so sending is blocked. Re-save the status to record a valid time.",
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: null,
      metaLeadId: leadDigits,
      occurrenceTimeIso,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id) {
    return {
      sendable: false,
      reason: "disabled",
      message: "Meta CRM feedback is not enabled for this workspace, so sending is disabled.",
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: config?.dataset_id ?? null,
      metaLeadId: leadDigits,
      occurrenceTimeIso,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  // Table allowlist: only leads from selected Workspace tables
  // may send. Unconfigured (NULL) or pre-migration configs stay
  // unrestricted; an explicit selection (even empty) is enforced
  // by stable flow id — the drawer explains exactly why.
  if (!(await isFlowAllowedForCrm(db, args.accountId, args.flowId))) {
    return {
      sendable: false,
      reason: "table_not_selected",
      message: TABLE_NOT_SELECTED_MESSAGE,
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: config?.dataset_id ?? null,
      metaLeadId: leadDigits,
      occurrenceTimeIso,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  // The dedicated CRM token must be configured — sending without
  // it is blocked here (and again at send time), with a message
  // pointing at Settings. Never falls back to any other credential.
  let hasCrmToken = true;
  try {
    await getCrmAccessToken(db, args.accountId);
  } catch (err) {
    if (err instanceof MetaCrmError && err.code === "invalid_input") {
      hasCrmToken = false;
    } else {
      throw err;
    }
  }
  if (!hasCrmToken) {
    return {
      sendable: false,
      reason: "no_token",
      message: "No Meta CRM access token is configured for this workspace. Add one in Settings → Meta → CRM Integration before sending.",
      flowId: args.flowId,
      runId: args.runId,
      status,
      stored,
      eventName,
      datasetId: config?.dataset_id ?? null,
      metaLeadId: leadDigits,
      occurrenceTimeIso,
      previewId: null,
      payload: null,
      requestBody: null,
      warnings: [],
      matchInfo: { hasEmail: false, hasPhone: false },
      lastEvent: await readLastEvent(db, args.accountId, args.runId),
    };
  }

  // Hashed matching identifiers (server-side only; raw values never
  // leave the resolver). Missing data never blocks when the valid
  // lead_id minimum is satisfied.
  const match = await resolveLeadMatchHashes(db, {
    accountId: args.accountId,
    runId: args.runId,
  });

  const warnings: string[] = [];
  if (override !== null) {
    warnings.push(
      "Previewing an unsaved status change — nothing is saved or sent until you confirm the exact payload below.",
    );
  } else if (stored === null) {
    warnings.push(
      "No saved status — showing the initial Lead stage with the lead creation time as the occurrence.",
    );
  }
  if (Date.parse(occurrenceTimeIso) < Date.parse(leadCreationIso) - 60_000) {
    warnings.push("The occurrence is before the lead was created — Meta may discard this event.");
  }
  if (Date.parse(nowIso) - Date.parse(occurrenceTimeIso) > 7 * 24 * 60 * 60_000) {
    warnings.push("The occurrence is older than 7 days — Meta rejects events that old.");
  }
  if (leadDigits.length < 15 || leadDigits.length > 17) {
    warnings.push(`The Meta Lead ID has an unexpected length (${leadDigits.length} digits; Meta documents 15–17).`);
  }
  if (!isSafeJsonInteger(leadDigits)) {
    warnings.push(
      `The Meta Lead ID exceeds the safe integer range and is sent as an exact digit string (precision preserved, never rounded).`,
    );
  }
  if (match.emailInvalid) warnings.push("The stored email address is malformed and was omitted from matching.");
  if (match.phoneInvalid) warnings.push("The stored phone number could not be normalized and was omitted from matching.");
  if (match.em.length === 0 && match.ph.length === 0) {
    warnings.push("No hashed email/phone available — matching relies on the Meta Lead ID alone.");
  }

  const previewId = buildLeadQualityPreviewId({
    accountId: args.accountId,
    flowId: args.flowId,
    runId: args.runId,
    eventName,
    toQuality: status,
    datasetId: config.dataset_id,
    metaLeadId: leadDigits,
    occurrenceTimeIso,
    matchEm: match.em,
    matchPh: match.ph,
  });
  // The preview payload comes from the SAME builder the send and
  // drain paths use, with the occurrence fixed above. No event_id:
  // the builder never emits one, so preview and wire body match.
  const payload = buildCrmEventPayload({
    eventName,
    eventTimeIso: occurrenceTimeIso,
    metaLeadId: leadDigits,
    match: { em: match.em, ph: match.ph },
    // Canonical in, configured outbound name out: initial Lead
    // previews show "initial_lead" only where opted in.
    initialEventName: normalizeInitialEventName(config?.initial_event_name),
  });
  // The COMPLETE outgoing body from the shared constructor — the
  // same object shape the HTTP layer serializes and posts.
  const requestBody = buildCrmRequestBody(payload);

  return {
    sendable: true,
    reason: null,
    message: `Ready to send ${eventName} for “${status}”.`,
    flowId: args.flowId,
    runId: args.runId,
    status,
    stored,
    eventName,
    datasetId: config.dataset_id,
    metaLeadId: leadDigits,
    occurrenceTimeIso,
    previewId,
    payload,
    requestBody,
    warnings,
    matchInfo: { hasEmail: match.em.length > 0, hasPhone: match.ph.length > 0 },
    lastEvent: await readLastEvent(db, args.accountId, args.runId),
  };
}

async function readLastEvent(  db: SupabaseClient,
  accountId: string,
  runId: string,
): Promise<LeadQualityLedgerSnapshot | null> {
  const { data, error } = await db
    .from("meta_crm_events")
    .select("id, event_name, event_time, status, last_error, sent_at, created_at")
    .eq("account_id", accountId)
    .eq("flow_run_id", runId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as {
    id: string;
    event_name: string;
    event_time: string | null;
    status: string;
    last_error: string | null;
    sent_at: string | null;
    created_at: string;
  };
  const ms = row.event_time ? Date.parse(row.event_time) : NaN;
  return {
    id: row.id,
    eventName: row.event_name,
    eventTime: Number.isNaN(ms) ? null : Math.floor(ms / 1000),
    status: row.status,
    lastError: row.last_error,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

/**
 * Latest stored quality for a lead, chained for the ledger's
 * from_quality. Falls back to "" (implicit initial) when this
 * lead has no sent event yet.
 */
export async function resolveManualFromQuality(
  db: SupabaseClient,
  args: { accountId: string; runId: string },
): Promise<string> {
  const { data, error } = await db
    .from("meta_crm_events")
    .select("to_quality")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const to = (data as { to_quality: string } | null)?.to_quality;
  return typeof to === "string" ? to : "";
}

// ---------- exact-payload prepare helpers -----------------------

export interface AttachedPreviewToken {
  previewToken: string;
  payloadHash: string;
  expiresAt: number;
}

/**
 * Mint the signed preview token for an assembled sendable
 * preview. Resolves the current match hashes and requires the
 * minted bytes to equal the preview's own request body (fail
 * closed on builder divergence → no token). Returns null when
 * the preview is not sendable.
 */
export async function attachPreviewToken(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    runId: string;
    kind: "transition";
    preview: LeadQualityPreview;
  },
): Promise<AttachedPreviewToken | null> {
  const p = args.preview;
  if (
    !p.sendable ||
    !p.requestBody ||
    !p.eventName ||
    !p.datasetId ||
    !p.metaLeadId ||
    !p.occurrenceTimeIso
  ) {
    return null;
  }
  const match = await resolveLeadMatchHashes(db, { accountId: args.accountId, runId: args.runId });
  const prepared = prepareDeliveryPreview({
    kind: args.kind,
    accountId: args.accountId,
    datasetId: p.datasetId,
    eventName: p.eventName,
    eventTimeIso: p.occurrenceTimeIso,
    metaLeadId: p.metaLeadId,
    match: { em: match.em, ph: match.ph },
    fromQuality: p.stored ?? "",
    toQuality: p.status,
    flowId: args.flowId,
    runId: args.runId,
    // Same mapping the assembly used, so the token binds the
    // previewed bytes exactly (fail closed on divergence).
    initialEventName: await getAccountInitialEventName(db, args.accountId),
  });
  // The token input set must hash to the assembled preview body —
  // guards against future builder divergence (fail closed).
  if (prepared.payloadHash !== hashRequestBody(p.requestBody)) return null;
  return {
    previewToken: prepared.previewToken,
    payloadHash: prepared.payloadHash,
    expiresAt: prepared.expiresAt,
  };
}

export interface TransitionPreview extends PreparedDeliveryPreview {
  preview: LeadQualityPreview;
  /** Previous stored value ("" when implicit) for the confirm drift check. */
  fromQuality: string;
}

/**
 * Read-only prepare for an UNSAVED status change: assemble the
 * preview for the candidate value (no writes, no Meta), then bind
 * every input into a signed token. Confirm redeems the token via
 * `confirmTransitionPreviewState` before any save+enqueue.
 */
export async function prepareTransitionPreview(
  db: SupabaseClient,
  args: { accountId: string; flowId: string; runId: string; toQuality: string; nowIso?: string },
): Promise<TransitionPreview> {
  const preview = await assembleLeadQualityPreview(db, {
    accountId: args.accountId,
    flowId: args.flowId,
    runId: args.runId,
    nowIso: args.nowIso,
    overrideToQuality: args.toQuality,
  });
  if (!preview.sendable || !preview.requestBody || !preview.eventName || !preview.datasetId || !preview.metaLeadId || !preview.occurrenceTimeIso) {
    return {
      preview,
      fromQuality: preview.stored ?? "",
      requestBody: preview.requestBody ?? { data: [] as never },
      payloadHash: "",
      previewToken: "",
      eventTime: 0,
      expiresAt: 0,
    };
  }
  const attached = await attachPreviewToken(db, {
    accountId: args.accountId,
    flowId: args.flowId,
    runId: args.runId,
    kind: "transition",
    preview,
  });
  if (!attached) {
    throw new Error("Preview assembly diverged from the delivery builder.");
  }
  return {
    preview,
    fromQuality: preview.stored ?? "",
    requestBody: preview.requestBody,
    payloadHash: attached.payloadHash,
    previewToken: attached.previewToken,
    eventTime: preparedEventTime(preview),
    expiresAt: attached.expiresAt,
  };
}

function preparedEventTime(preview: LeadQualityPreview): number {
  const payload = preview.payload;
  return payload && typeof payload.event_time === "number" ? payload.event_time : 0;
}

export interface RetryLedgerPreview extends PreparedDeliveryPreview {
  sendable: boolean;
  reason: string | null;
  message: string;
  rowId: string;
  eventName: CrmEventName | null;
  datasetId: string | null;
  metaLeadId: string | null;
  occurrenceTimeIso: string | null;
}

/**
 * Read-only prepare for retrying one failed/skipped ledger row:
 * returns the exact payload that WOULD be resent plus a signed
 * token. A stored confirmed snapshot previews byte-identically
 * (the exact bytes the drain will send); legacy rows preview the
 * deterministic rebuild — the same bytes the drain sends today.
 * Never writes, never touches Meta.
 */
export async function getRetryLedgerPreview(
  db: SupabaseClient,
  args: { accountId: string; eventId: string },
): Promise<RetryLedgerPreview> {
  const notFound = (message: string, reason = "missing_row"): RetryLedgerPreview => ({
    sendable: false,
    reason,
    message,
    rowId: args.eventId,
    eventName: null,
    datasetId: null,
    metaLeadId: null,
    occurrenceTimeIso: null,
    requestBody: { data: [] as never },
    payloadHash: "",
    previewToken: "",
    eventTime: 0,
    expiresAt: 0,
  });
  const { data, error } = await db
    .from("meta_crm_events")
    .select("id, event_name, event_time, meta_lead_id, dataset_id, status, payload_snapshot, payload_hash")
    .eq("id", args.eventId)
    .eq("account_id", args.accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    id?: unknown;
    event_name?: unknown;
    event_time?: unknown;
    meta_lead_id?: unknown;
    dataset_id?: unknown;
    status?: unknown;
    payload_snapshot?: unknown;
    payload_hash?: unknown;
  } | null;
  if (!row || typeof row.id !== "string") return notFound("Event not found for this workspace.");
  if (row.status !== "failed" && row.status !== "skipped") {
    return { ...notFound("Only failed or skipped events can be retried.", "not_retryable"), rowId: row.id };
  }
  if (
    typeof row.event_name !== "string" ||
    typeof row.meta_lead_id !== "string" ||
    typeof row.dataset_id !== "string" ||
    typeof row.event_time !== "string"
  ) {
    return { ...notFound("This event row is incomplete and cannot be retried.", "invalid_row"), rowId: row.id };
  }
  // Exact retry sends resend the STORED occurrence — never the
  // retry moment. The canonical name is pinned here so legacy
  // rows preview exactly what the drain transmits.
  const canonical =
    toCanonicalEventName(row.event_name) ??
    (isCrmEventName(row.event_name) ? (row.event_name as CrmEventName) : null);
  if (!canonical) {
    return { ...notFound("This event has no mappable event name and cannot be retried.", "unmapped"), rowId: row.id };
  }
  // A stored confirmed snapshot IS the payload (byte-identical to
  // what the user confirmed). Its match hashes travel inside the
  // body — later contact edits can never alter this retry.
  const stored = row.payload_snapshot;
  if (stored !== null && stored !== undefined && isCrmRequestBody(stored)) {
    const storedHash = hashRequestBody(stored);
    const body = stored.data[0];
    const matchEm = Array.isArray(body.user_data.em) ? body.user_data.em.filter((s): s is string => typeof s === "string") : [];
    const matchPh = Array.isArray(body.user_data.ph) ? body.user_data.ph.filter((s): s is string => typeof s === "string") : [];
    const { previewToken, expiresAt } = issuePreviewTokenForBody({
      kind: "retry-ledger",
      accountId: args.accountId,
      datasetId: row.dataset_id,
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
      message: "Ready to retry this event with the exact confirmed payload.",
      rowId: row.id,
      eventName: canonical,
      datasetId: row.dataset_id,
      metaLeadId: row.meta_lead_id,
      occurrenceTimeIso: row.event_time,
      requestBody: stored,
      payloadHash: storedHash,
      previewToken,
      eventTime: body.event_time,
      expiresAt,
    };
  }
  const runId = await readRunIdForRow(db, args.accountId, row.id);
  const match = await resolveLeadMatchHashes(db, { accountId: args.accountId, runId: runId ?? "" });
  const prepared = prepareDeliveryPreview({
    kind: "retry-ledger",
    accountId: args.accountId,
    datasetId: row.dataset_id,
    eventName: canonical,
    eventTimeIso: row.event_time,
    metaLeadId: row.meta_lead_id,
    match: { em: match.em, ph: match.ph },
    rowId: row.id,
    // Retry resends use the current workspace mapping, exactly
    // like the drain rebuild — same bytes the drain transmits.
    initialEventName: await getAccountInitialEventName(db, args.accountId),
  });
  return {
    sendable: true,
    reason: null,
    message: "Ready to retry this event with the exact payload below.",
    rowId: row.id,
    eventName: canonical,
    datasetId: row.dataset_id,
    metaLeadId: row.meta_lead_id,
    occurrenceTimeIso: row.event_time,
    requestBody: prepared.requestBody,
    payloadHash: prepared.payloadHash,
    previewToken: prepared.previewToken,
    eventTime: prepared.eventTime,
    expiresAt: prepared.expiresAt,
  };
}

async function readRunIdForRow(db: SupabaseClient, accountId: string, eventId: string): Promise<string | null> {
  try {
    const { data } = await db
      .from("meta_crm_events")
      .select("flow_run_id")
      .eq("id", eventId)
      .eq("account_id", accountId)
      .maybeSingle();
    const runId = (data as { flow_run_id?: unknown } | null)?.flow_run_id;
    return typeof runId === "string" ? runId : null;
  } catch {
    return null;
  }
}

export interface ConfirmedTransition {
  claims: PreviewTokenClaims;
  confirmedBody: CrmRequestBody;
  eventName: CrmEventName;
  datasetId: string;
}

/**
 * Confirm-step verification for an UNSAVED status change, called
 * BEFORE the Workspace save writes anything. Verifies the signed
 * preview token (signature, workspace, kind, expiry, flow/run
 * binding), requires the previously stored value and the
 * candidate to still match the token, then rebuilds the payload
 * from CURRENT live inputs and requires byte-identical wire
 * bytes. Throws MetaCrmError (400 invalid, 409 stale, 410
 * expired) — callers must not write anything when this throws,
 * so Cancel/stale previews always mean zero writes.
 */
export async function verifyTransitionTokenForSave(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    runId: string;
    stored: string;
    previous: string | null;
    previewToken: unknown;
  },
): Promise<ConfirmedTransition> {
  const { MetaCrmError: CrmErr } = await import("./datasets");
  const claims = verifyDeliveryPreviewToken(args.previewToken, {
    accountId: args.accountId,
    expectedKinds: ["transition"],
  });
  if (
    (claims.flowId && claims.flowId !== args.flowId) ||
    (claims.runId && claims.runId !== args.runId)
  ) {
    throw new CrmErr({
      code: "invalid_input",
      message: "This preview token is not valid for this delivery.",
      status: 400,
    });
  }
  if (claims.toQuality !== args.stored) {
    throw new CrmErr({
      code: "invalid_input",
      message: "The status changed after the preview. Fetch a fresh payload preview.",
      status: 400,
    });
  }
  if ((claims.fromQuality ?? "") !== (args.previous ?? "")) {
    throw new CrmErr({
      code: "stale_preview",
      message: "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
      status: 409,
    });
  }
  const eventName = leadQualityToEvent(args.stored);
  if (!eventName || eventName !== claims.eventName) {
    throw new CrmErr({
      code: "invalid_input",
      message: "This status does not map to a Meta event.",
      status: 400,
    });
  }
  // Pin the destination at confirm time: a dataset switch between
  // preview and confirm fails closed with a fresh preview.
  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id || config.dataset_id !== claims.datasetId) {
    throw new CrmErr({
      code: "stale_preview",
      message: "The preview changed (status, dataset, or lead). Review the fresh preview and send again.",
      status: 409,
    });
  }
  const { data: sub } = await db
    .from("meta_lead_submissions")
    .select("meta_lead_id")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  const metaLeadId = (sub as { meta_lead_id?: unknown } | null)?.meta_lead_id;
  if (typeof metaLeadId !== "string" || metaLeadId.trim() === "") {
    throw new CrmErr({
      code: "invalid_input",
      message: "This lead has no Meta Lead ID and cannot be sent to Meta.",
      status: 400,
    });
  }
  const match = await resolveLeadMatchHashes(db, { accountId: args.accountId, runId: args.runId });
  const confirmedBody = assertPreviewFresh({
    claims,
    eventName,
    eventTimeIso: claims.eventTimeIso,
    metaLeadId: metaLeadId.trim(),
    datasetId: claims.datasetId,
    match: { em: match.em, ph: match.ph },
  });
  return { claims, confirmedBody, eventName, datasetId: claims.datasetId };
}
