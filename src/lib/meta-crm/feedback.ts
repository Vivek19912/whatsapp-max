// ============================================================
// Meta CRM feedback — config, durable event outbox, and drain
// (Feature: Instant Form lead-quality → Meta Conversions API).
//
// Flow:
//   * "Lead Quality" cell saved -> stores the status ONLY (the
//     workspace-values save path deliberately contains no CRM
//     hook; selecting, clearing, or re-saving never sends).
//   * Explicit Send to Meta (POST .../manual-send, after the user
//     reviews the backend-generated preview from GET .../preview)
//     -> enqueue the mapped event for the CURRENT stored status.
//   * Drain (cron sweep + prompt post-response trigger) sends
//     pending rows server-side with the account's stored Meta
//     connection token. Tokens are never persisted here, never
//     logged, never returned.
//
// This is a NEW, independent integration. It does NOT inspect,
// reuse, or depend on the retired Conversions API (`meta-capi`)
// implementation, which remains untouched and hidden.
//
// Deduplication: cross-table event identity (account, dataset,
// Meta lead, event) is claimed atomically — see
// `meta_crm_event_claims` + `enqueue_meta_crm_event()` (migration
// 185). One identity yields at most one created event; repeats
// return the canonical row as deduplicated, whatever the
// quality transition. The row's event_uuid stays internal
// (history/retries/auditing) and is never sent to Meta — the
// Meta payload carries no event_id, and retries resend the
// identical stored occurrence. Historical duplicates stay
// untouched in the ledger; the queue never transmits an extra
// copy once an equivalent event was sent (see the drain guard).
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

import { isUniqueViolation } from "./store";
import { MetaCrmError, verifyDatasetOwnership } from "./datasets";
import {
  buildCrmEventPayload,
  canonicalEquivalents,
  describeCrmRequestBodyIssue,
  INITIAL_LEAD_OUTBOUND_EVENT,
  isCrmEventName,
  leadQualityToEvent,
  normalizeInitialEventName,
  sendCrmEvent,
  sendCrmRequestBody,
  toCanonicalEventName,
  type CrmEventName,
  type CrmRequestBody,
} from "./lead-quality";
import { hashRequestBody, hashRequestBodyAsStored } from "./delivery-preview";
import { resolveLeadMatchHashes } from "./matching";

// ---------- config ---------------------------------------------

export interface CrmFeedbackConfig {
  account_id: string;
  dataset_ref: string | null;
  dataset_id: string | null;
  business_portfolio_id: string | null;
  dataset_name: string | null;
  /**
   * Dedicated Meta CRM access token, application-encrypted
   * (AES-256-GCM). NEVER the Meta Lead Ads connection token, never
   * plaintext, never returned by any API.
   */
  access_token: string | null;
  enabled: boolean;
  verified_at: string | null;
  last_error: string | null;
  last_event_at: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Opt-in: automatically enqueue the initial `Lead` event when a
   * new Meta Instant Form lead arrives. Defaults to false — later
   * stages are always manual.
   */
  auto_send_lead: boolean;
  /**
   * Outbound Meta event_name for initial Lead events ("Lead" or
   * "initial_lead"). NULL (including all rows created before this
   * column existed) = legacy "Lead" behavior. Internal stage
   * names and ledger values stay canonical "Lead" regardless.
   */
  initial_event_name: string | null;
  /**
   * UI-only: display the Lead Quality column in Workspace tables.
   * Defaults to true. Hiding changes nothing stored or sent.
   */
  show_lead_quality: boolean;
  /**
   * Enforced table allowlist: Meta Lead Ads flow ids whose leads
   * may send CRM events to Meta. NULL (including all rows created
   * before this column existed) = unrestricted legacy behavior.
   * An explicit array — even empty — is enforced everywhere
   * (enqueue, preview/manual send, drain). Names are never
   * stored, so renames cannot corrupt the selection.
   */
  allowed_flow_ids: string[] | null;
}

export interface PublicCrmFeedbackConfig {
  enabled: boolean;
  datasetId: string | null;
  businessPortfolioId: string | null;
  datasetName: string | null;
  verifiedAt: string | null;
  lastError: string | null;
  lastEventAt: string | null;
  /** Whether a CRM token is stored — the value itself never leaves the server. */
  hasToken: boolean;
  /** Opt-in automatic initial Lead events for new Meta leads. */
  autoSendLead: boolean;
  /** UI-only: display the Lead Quality column in Workspace tables. */
  showLeadQuality: boolean;
  /**
   * Enforced table allowlist (flow ids). Null = unrestricted
   * legacy behavior; an explicit array (even empty) is enforced.
   */
  allowedFlowIds: string[] | null;
  /**
   * Outbound Meta event_name for initial Lead events ("Lead" or
   * "initial_lead"). Internal stage names and ledger values stay
   * canonical "Lead"; only the wire payload is renamed.
   */
  initialEventName: string;
}

export function toPublicCrmFeedbackConfig(row: CrmFeedbackConfig | null): PublicCrmFeedbackConfig {
  return {
    enabled: row?.enabled ?? false,
    datasetId: row?.dataset_id ?? null,
    businessPortfolioId: row?.business_portfolio_id ?? null,
    datasetName: row?.dataset_name ?? null,
    verifiedAt: row?.verified_at ?? null,
    lastError: row?.last_error ?? null,
    lastEventAt: row?.last_event_at ?? null,
    hasToken: !!row?.access_token,
    autoSendLead: row?.auto_send_lead ?? false,
    showLeadQuality: row?.show_lead_quality ?? true,
    allowedFlowIds: Array.isArray(row?.allowed_flow_ids)
      ? (row.allowed_flow_ids as unknown[]).filter((v): v is string => typeof v === "string")
      : null,
    initialEventName: normalizeInitialEventName(row?.initial_event_name),
  };
}

/**
 * Workspace-configured outbound name for initial Lead events.
 * Reads the account's `initial_event_name` ("Lead" default) and
 * fails closed to the legacy standard name on any read problem,
 * so a missing column or row can never change what Meta
 * receives — sends stay byte-identical until explicitly opted in.
 */
export async function getAccountInitialEventName(
  db: SupabaseClient,
  accountId: string,
): Promise<"Lead" | "initial_lead"> {
  try {
    const config = await getCrmFeedbackConfig(db, accountId);
    return normalizeInitialEventName(config?.initial_event_name);
  } catch {
    return "Lead";
  }
}

export async function getCrmFeedbackConfig(
  db: SupabaseClient,
  accountId: string,
): Promise<CrmFeedbackConfig | null> {
  const { data, error } = await db
    .from("meta_crm_config")
    .select("*")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) throw error;
  return (data as CrmFeedbackConfig | null) ?? null;
}

/**
 * Table allowlist check: may this Workspace table's leads send CRM
 * events to Meta?
 *
 * - No config row, or an `allowed_flow_ids` of NULL (every row
 *   predating migration 183), means the owner never configured a
 *   selection → unrestricted legacy behavior (true).
 * - A missing `allowed_flow_ids` column (migration 183 not
 *   applied) also means no selection could exist → unrestricted
 *   (true), never a send-time 500.
 * - An explicit array (even empty) is enforced by stable flow id:
 *   names are never consulted, so renames cannot bypass or break
 *   the check. An unattributable (empty/unknown) flow id under an
 *   explicit allowlist fails closed (false).
 */
export async function isFlowAllowedForCrm(
  db: SupabaseClient,
  accountId: string,
  flowId: string | null | undefined,
): Promise<boolean> {
  let config: CrmFeedbackConfig | null;
  try {
    config = await getCrmFeedbackConfig(db, accountId);
  } catch (err) {
    if (isMissingConfigColumn(err, "allowed_flow_ids")) return true;
    throw err;
  }
  if (!config) return true;
  const raw: unknown = (config as { allowed_flow_ids?: unknown }).allowed_flow_ids;
  if (raw === null || raw === undefined) return true;
  if (!Array.isArray(raw)) return true;
  if (typeof flowId !== "string" || flowId === "") return false;
  return (raw as unknown[]).some((v) => v === flowId);
}

/** Exact user-facing message when a table is not selected for CRM sending. */
export const TABLE_NOT_SELECTED_MESSAGE =
  "Meta CRM sending is disabled for this Workspace table. Enable this table in CRM Integration settings to send events.";

/**
 * Save the per-account feedback config. Enabling requires a
 * dataset that belongs to this account AND a dedicated Meta CRM
 * access token that passes Meta verification (fail closed).
 * Disabling (or clearing the dataset) never needs verification and
 * never erases the stored token.
 *
 * Token semantics (`accessToken` arg):
 *   * `undefined` → keep the currently stored token (including on
 *     disable — temporarily switching feedback off never erases it).
 *   * `""`        → securely remove the stored token.
 *   * non-empty   → validate + verify the replacement against the
 *     chosen dataset, then store it encrypted.
 *
 * `autoSendLead` / `showLeadQuality` (when provided) are stored
  * in both paths —
 * disabling feedback never implies disabling the preference, and
 * enabling never flips it on silently. Omitted → preserved.
 *
 * The Meta Lead Ads connection token is NEVER consulted here — not
 * for verification, not for sending, not as a fallback.
 */
export async function saveCrmFeedbackConfig(
  db: SupabaseClient,
  args: {
    accountId: string;
    enabled: boolean;
    datasetRowId: string | null;
    actorUserId: string;
    accessToken?: string;
    autoSendLead?: boolean;
    showLeadQuality?: boolean;
    /**
     * Enforced table allowlist (Meta Lead Ads flow ids).
     * `undefined` = preserve the stored value. An explicit array
     * (even empty) replaces it after ownership validation: every
     * id must be one of this account's Meta Lead Ads tables.
     */
    allowedFlowIds?: string[];
    /**
     * Outbound Meta event_name for initial Lead events ("Lead" or
     * "initial_lead"). `undefined` = preserve the stored value.
     * Anything else is rejected — never silently coerced.
     */
    initialEventName?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{ config: CrmFeedbackConfig; ownershipVerified: boolean }> {
  const { data: datasets, error: dsErr } = await db
    .from("meta_crm_datasets")
    .select("id, dataset_id, business_portfolio_id, dataset_name")
    .eq("account_id", args.accountId);
  if (dsErr) throw dsErr;
  const rows = (datasets ?? []) as Array<{
    id: string;
    dataset_id: string;
    business_portfolio_id: string;
    dataset_name: string;
  }>;

  // Outbound initial-event name: explicit opt-in only. Unknown
  // values fail closed with a 400 — never silently coerced, so a
  // typo can never change what Meta receives.
  if (
    args.initialEventName !== undefined &&
    args.initialEventName !== "Lead" &&
    args.initialEventName !== INITIAL_LEAD_OUTBOUND_EVENT
  ) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: 'initialEventName must be "Lead" or "initial_lead".',
      status: 400,
    });
  }
  const initialEventNamePatch =
    args.initialEventName === undefined
      ? {}
      : { initial_event_name: args.initialEventName };

  if (!args.enabled) {
    // Disabling clears the dataset selection but NEVER the stored
    // CRM token (explicit removal only) and never needs Meta.
    const tokenPatch: Record<string, unknown> =
      args.accessToken === undefined
        ? {}
        : args.accessToken.trim() === ""
          ? { access_token: null }
          : { access_token: encrypt(args.accessToken.trim()) };
    // Ownership-validated table allowlist rides along when the
    // caller provides it (omitted = preserved).
    const tablesPatch = await resolveAllowedFlowIdsPatch(db, args.accountId, args.allowedFlowIds);
    const { data, error } = await db
      .from("meta_crm_config")
      .upsert(
        {
          account_id: args.accountId,
          dataset_ref: null,
          dataset_id: null,
          business_portfolio_id: null,
          dataset_name: null,
          enabled: false,
          verified_at: null,
          last_error: null,
          updated_by: args.actorUserId,
          updated_at: new Date().toISOString(),
          ...tokenPatch,
          ...tablesPatch,
          ...(args.autoSendLead === undefined ? {} : { auto_send_lead: args.autoSendLead }),
          ...(args.showLeadQuality === undefined ? {} : { show_lead_quality: args.showLeadQuality }),
          ...initialEventNamePatch,
        },
        { onConflict: "account_id" },
      )
      .select("*")
      .single();
    if (error || !data) throw error ?? new Error("Failed to save CRM feedback config.");
    return { config: data as CrmFeedbackConfig, ownershipVerified: false };
  }

  const chosen = rows.find((r) => r.id === args.datasetRowId);
  if (!chosen) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Select a CRM dataset from this workspace first.",
      status: 400,
    });
  }

  // Resolve the dedicated CRM token: an explicit replacement wins,
  // explicit removal while enabling is rejected, otherwise the
  // stored token applies. The Meta Lead Ads connection token is
  // never consulted — not here, not at send time, never.
  const tokenOp =
    args.accessToken === undefined
      ? "keep"
      : args.accessToken.trim() === ""
        ? "remove"
        : "replace";
  if (tokenOp === "remove") {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Cannot enable CRM feedback while removing its access token. Save a replacement token first.",
      status: 400,
    });
  }
  const candidateToken = tokenOp === "replace" ? (args.accessToken as string).trim() : null;
  let effectiveToken: string | null = candidateToken;
  if (!effectiveToken) {
    try {
      effectiveToken = await getCrmAccessToken(db, args.accountId);
    } catch {
      effectiveToken = null;
    }
  }
  if (!effectiveToken) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Add a Meta CRM access token below before enabling feedback. The token is verified against the selected dataset.",
      status: 400,
    });
  }

  // Verify with the dedicated CRM credential only. Every uncertainty
  // surfaces its own precise error (expired token, missing
  // permission, bad portfolio id, outage) — never the generic
  // ownership message. A saved-then-stored token is re-verified on
  // every enable; saving alone never marks anything verified.
  const token: string = effectiveToken;
  let ownership: { verified: true } | { verified: false; reason: string };
  try {
    ownership = await verifyDatasetOwnership({
      businessPortfolioId: chosen.business_portfolio_id,
      datasetId: chosen.dataset_id,
      accessToken: token,
      fetchImpl: args.fetchImpl ?? fetch,
    });
  } catch (err) {
    // Precise failure (auth / permission / bad id / outage):
    // record it verbatim and stay disabled. Fail closed, but loud.
    const message =
      err instanceof MetaCrmError
        ? err.message
        : "Could not verify dataset ownership with Meta. Try again.";
    const { error: saveErr } = await db
      .from("meta_crm_config")
      .upsert(
        {
          account_id: args.accountId,
          dataset_ref: chosen.id,
          dataset_id: chosen.dataset_id,
          business_portfolio_id: chosen.business_portfolio_id,
          dataset_name: chosen.dataset_name,
          enabled: false,
          verified_at: null,
          last_error: message.slice(0, 500),
          updated_by: args.actorUserId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "account_id" },
      );
    if (saveErr) throw saveErr;
    throw err;
  }
  if (!ownership.verified) {
    const { error } = await db
      .from("meta_crm_config")
      .upsert(
        {
          account_id: args.accountId,
          dataset_ref: chosen.id,
          dataset_id: chosen.dataset_id,
          business_portfolio_id: chosen.business_portfolio_id,
          dataset_name: chosen.dataset_name,
          enabled: false,
          verified_at: null,
          last_error: ownership.reason.slice(0, 500),
          updated_by: args.actorUserId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "account_id" },
      );
    if (error) throw error;
    throw new MetaCrmError({
      code: "forbidden",
      message: ownership.reason,
      status: 403,
    });
  }

  const now = new Date().toISOString();
  // Ownership-validated table allowlist (omitted = preserved).
  const tablesPatch = await resolveAllowedFlowIdsPatch(db, args.accountId, args.allowedFlowIds);
  const { data, error } = await db
    .from("meta_crm_config")
    .upsert(
      {
        account_id: args.accountId,
        dataset_ref: chosen.id,
        dataset_id: chosen.dataset_id,
        business_portfolio_id: chosen.business_portfolio_id,
        dataset_name: chosen.dataset_name,
        enabled: true,
        verified_at: now,
        last_error: null,
        updated_by: args.actorUserId,
        updated_at: now,
        // Store the replacement only after it verified above.
        // Untouched (`keep`) omits the key so the stored token
        // survives the upsert byte-for-byte. The auto-send
        // preference rides along only when explicitly provided.
        ...(tokenOp === "replace" ? { access_token: encrypt(candidateToken as string) } : {}),
        ...tablesPatch,
        ...(args.autoSendLead === undefined ? {} : { auto_send_lead: args.autoSendLead }),
        ...(args.showLeadQuality === undefined ? {} : { show_lead_quality: args.showLeadQuality }),
        ...initialEventNamePatch,
      },
      { onConflict: "account_id" },
    )
    .select("*")
    .single();
  if (error || !data) throw error ?? new Error("Failed to save CRM feedback config.");
  return { config: data as CrmFeedbackConfig, ownershipVerified: true };
}

/**
 * Validate + normalize a caller-provided table allowlist. Omitted
 * (`undefined`) = preserve the stored value (no key in the patch).
 * An explicit array replaces it after ownership validation: every
 * id must be one of this account's Meta Lead Ads tables
 * (names are never trusted — ids only). Unknown, foreign, or
 * non-Meta ids are rejected, never silently stored.
 */
async function resolveAllowedFlowIdsPatch(
  db: SupabaseClient,
  accountId: string,
  allowedFlowIds: string[] | undefined,
): Promise<Record<string, unknown>> {
  if (allowedFlowIds === undefined) return {};
  if (!Array.isArray(allowedFlowIds)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Select Workspace tables from this account's Meta Lead Ads tables.",
      status: 400,
    });
  }
  const ids = [...new Set(allowedFlowIds.filter((v): v is string => typeof v === "string"))];
  if (ids.length === 0) return { allowed_flow_ids: [] };
  const { data, error } = await db
    .from("flows")
    .select("id")
    .eq("account_id", accountId)
    .eq("kind", "meta_lead_ads")
    .in("id", ids);
  if (error) throw error;
  const own = new Set(((data ?? []) as Array<{ id: unknown }>).map((r) => r.id));
  const foreign = ids.filter((id) => !own.has(id));
  if (foreign.length > 0) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Select Workspace tables from this account's Meta Lead Ads tables.",
      status: 400,
    });
  }
  return { allowed_flow_ids: ids };
}

/**
 * True when a Supabase/PostgREST error means the named
 * meta_crm_config column does not exist — i.e. its migration has
 * not been applied in this environment. The error is a plain
 * object (no `.status`), which is exactly what toErrorResponse
 * turns into a bare 500, so callers must map it to an actionable
 * message instead.
 */
export function isMissingConfigColumn(err: unknown, column: "access_token" | "auto_send_lead" | "show_lead_quality" | "allowed_flow_ids" | "initial_event_name"): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === "42703" &&
    typeof message === "string" &&
    message.includes(column)
  );
}

export function isMissingAccessTokenColumn(err: unknown): boolean {
  return isMissingConfigColumn(err, "access_token");
}

/** Actionable message when migrations 176–178 are missing (shared by routes). */
export const TOKEN_STORAGE_MISSING_MESSAGE =
  "CRM storage is not ready: database migrations 176–178 have not been applied. Apply them, then save again.";

/** Actionable message when migration 183 is missing (shared by routes). */
export const TABLES_STORAGE_MISSING_MESSAGE =
  "CRM table selection is not ready yet: database migration 183_meta_crm_allowed_tables has not been applied. Apply it, then save again.";

/** Actionable message when migration 192 is missing (shared by routes). */
export const INITIAL_EVENT_NAME_STORAGE_MISSING_MESSAGE =
  "CRM initial-event naming is not ready yet: database migration 192_meta_crm_initial_event_name has not been applied. Apply it, then save again.";

/** Actionable message when migration 189 is missing (shared by routes). */
export const CANONICAL_EVENTS_STORAGE_MISSING_MESSAGE =
  "CRM event storage is not ready for this event name: database migration 189_meta_crm_canonical_event_names has not been applied. Apply it, then try again.";

/**
 * True when a Supabase/PostgREST error means the payload-snapshot
 * columns do not exist — i.e. migration 190 has not been applied
 * in this environment. Snapshot persistence is best-effort there:
 * the drain falls back to the legacy rebuild path, so callers
 * swallow this and keep the original outcome.
 */
export function isMissingPayloadSnapshotColumn(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code !== "42703") return false;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === "string" &&
    (message.includes("payload_snapshot") || message.includes("payload_hash"))
  );
}

/**
 * True when a Supabase/PostgREST error means a meta_crm CHECK
 * rejected a canonical event name (Interested, Qualified, Booked)
 * because migration 189 has not been applied in this environment
 * — i.e. the ledger/claims/replays tables still enforce the
 * pre-189 name list. Surfaces as an actionable 400 instead of a
 * bare 500 so operators apply the additive migration rather than
 * chasing a phantom Meta rejection.
 */
export function isMissingCanonicalEventNames(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code !== "23514") return false;
  const parts = [
    (err as { message?: unknown }).message,
    (err as { details?: unknown }).details,
    (err as { hint?: unknown }).hint,
  ];
  const text = parts.filter((p) => typeof p === "string").join(" ");
  return /event_name/i.test(text) && /check/i.test(text);
}

/**
 * Map a storage-layer CHECK rejection on a canonical event name to
 * an actionable invalid_input error. Callers keep every other
 * failure on its existing path.
 */
function canonicalNamesStorageError(): MetaCrmError {
  return new MetaCrmError({
    code: "invalid_input",
    message: CANONICAL_EVENTS_STORAGE_MISSING_MESSAGE,
    status: 400,
  });
}

/**
 * Retrieve the workspace's dedicated Meta CRM access token,
 * decrypted in server memory only. Throws `invalid_input` when no
 * token is stored (callers park the work instead of retrying) and
 * never logs or returns the value. A missing storage column (42703
 * when migration 176 is not applied) becomes an actionable 503,
 * never a bare 500. The Meta Lead Ads connection token is never
 * consulted.
 */
export async function getCrmAccessToken(
  db: SupabaseClient,
  accountId: string,
): Promise<string> {
  const { data, error } = await db
    .from("meta_crm_config")
    .select("access_token")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) {
    if (isMissingAccessTokenColumn(error)) {
      throw new MetaCrmError({
        code: "invalid_input",
        message: TOKEN_STORAGE_MISSING_MESSAGE,
        status: 503,
      });
    }
    throw error;
  }
  const encrypted = (data as { access_token: string | null } | null)?.access_token;
  if (!encrypted) {
    throw new MetaCrmError({
      code: "invalid_input",
      message:
        "No Meta CRM access token is configured for this workspace. Add one in Settings → Meta → CRM Integration before sending.",
      status: 400,
    });
  }
  try {
    return decrypt(encrypted);
  } catch {
    throw new MetaCrmError({
      code: "invalid_input",
      message:
        "The stored Meta CRM access token cannot be read. Save a new token in Settings → Meta → CRM Integration.",
      status: 400,
    });
  }
}

// ---------- events ----------------------------------------------

export type CrmEventStatus = "pending" | "sent" | "failed" | "skipped";

export interface CrmEventRow {
  id: string;
  account_id: string;
  flow_id: string | null;
  flow_run_id: string | null;
  submission_id: string | null;
  meta_lead_id: string;
  event_name: string;
  from_quality: string;
  to_quality: string;
  event_time: string;
  event_uuid: string;
  dataset_id: string;
  status: CrmEventStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  meta_response: unknown;
  next_retry_at: string;
  sent_at: string | null;
  created_by: string | null;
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

export interface EnqueueLeadQualityEventArgs {
  accountId: string;
  flowId: string | null;
  runId: string;
  /** Stored display values ("" = implicit initial Lead). */
  fromQuality: string;
  toQuality: string;
  eventTimeIso: string;
  actorUserId: string | null;
  /** Injectable Meta fetch for tests (verification only). */
  fetchImpl?: typeof fetch;
  /**
   * Confirmed exact-payload snapshot (from a verified preview
   * token). Persisted on the fresh row so the drain transmits the
   * previewed bytes identically. Omitted for legacy callers
   * (drain rebuilds as before).
   */
  payloadSnapshot?: CrmRequestBody | null;
  /** SHA-256 over the exact wire bytes of `payloadSnapshot`. */
  payloadHash?: string | null;
}

/**
 * Persist the confirmed exact-payload snapshot on a freshly
 * created ledger row. Best-effort on pre-190 databases (missing
 * columns → the drain uses the legacy rebuild path); any other
 * failure throws so a confirmed delivery never silently loses its
 * previewed bytes.
 */
export async function persistEventPayloadSnapshot(
  db: SupabaseClient,
  args: { eventId: string; accountId: string; payloadSnapshot: CrmRequestBody; payloadHash: string },
): Promise<void> {
  try {
    const { error } = await db
      .from("meta_crm_events")
      .update({
        payload_snapshot: args.payloadSnapshot as never,
        payload_hash: args.payloadHash,
        updated_at: new Date().toISOString(),
      })
      .eq("id", args.eventId)
      .eq("account_id", args.accountId);
    if (error) throw error;
  } catch (err) {
    if (isMissingPayloadSnapshotColumn(err)) return;
    throw err;
  }
}

/**
 * Validate a stored confirmed payload snapshot for drain-time
 * transmission. Returns the exact body to send plus which hash
 * generation it matched:
 *   * `canonical` — current order-insensitive hash;
 *   * `legacy` — pre-fix order-sensitive hash (rows confirmed
 *     before canonical hashing; same confirmed bytes, recognized
 *     read-only so legitimate history keeps flowing);
 *   * `none` — snapshot without a recorded hash (shape-checked only).
 * Anything else reports precisely WHY it cannot be sent
 * (`no_snapshot` = legacy row → caller rebuilds deterministically).
 */
export type DrainSnapshotVerdict =
  | { ok: true; requestBody: CrmRequestBody; hashKind: "canonical" | "legacy" | "none" }
  | { ok: false; reason: "no_snapshot" | "schema" | "row_mismatch" | "hash_mismatch"; detail: string };

export function verifyDrainSnapshot(
  row: Pick<
    CrmEventRow,
    "payload_snapshot" | "payload_hash" | "meta_lead_id" | "event_name" | "event_time"
  >,
): DrainSnapshotVerdict {
  const snapshot = row.payload_snapshot ?? null;
  if (snapshot === null || snapshot === undefined) {
    return { ok: false, reason: "no_snapshot", detail: "no confirmed snapshot stored" };
  }
  const issue = describeCrmRequestBodyIssue(snapshot);
  if (issue !== null) {
    return { ok: false, reason: "schema", detail: issue };
  }
  const body = snapshot as CrmRequestBody;
  const event = body.data[0];
  // Row binding: the snapshot must describe THIS row's delivery
  // identity (lead, event, occurrence) — a snapshot attached to
  // the wrong row must never be transmitted.
  const rowLead = typeof row.meta_lead_id === "string" ? row.meta_lead_id.trim() : "";
  if (rowLead === "" || event.user_data.lead_id !== rowLead) {
    return { ok: false, reason: "row_mismatch", detail: "snapshot lead does not match the ledger row" };
  }
  const rowCanonical = toCanonicalEventName(row.event_name);
  if (rowCanonical === null || rowCanonical !== event.event_name) {
    return { ok: false, reason: "row_mismatch", detail: "snapshot event does not match the ledger row" };
  }
  const rowMs = Date.parse(row.event_time);
  if (Number.isNaN(rowMs) || Math.floor(rowMs / 1000) !== event.event_time) {
    return { ok: false, reason: "row_mismatch", detail: "snapshot occurrence does not match the ledger row" };
  }
  const storedHash = typeof row.payload_hash === "string" ? row.payload_hash : null;
  if (storedHash === null) {
    return { ok: true, requestBody: body, hashKind: "none" };
  }
  if (storedHash === hashRequestBody(body)) {
    return { ok: true, requestBody: body, hashKind: "canonical" };
  }
  if (storedHash === hashRequestBodyAsStored(body)) {
    return { ok: true, requestBody: body, hashKind: "legacy" };
  }
  return { ok: false, reason: "hash_mismatch", detail: "recorded hash matches neither canonical nor stored byte order (possible post-confirm modification)" };
}

/** A previously recorded event for one dataset + lead + event name. */
export interface ExistingCrmEvent {
  id: string;
  status: string;
}

/**
 * Cross-table duplicate lookup: the newest recorded row for one
 * Meta dataset + Meta Lead ID + event name, regardless of table,
 * run, or quality transition. Preference order is sent, then
 * pending, then failed, then skipped (newest first within a
 * state), so callers report the most meaningful delivery state.
 * Returns null when nothing was ever recorded — the ONLY case in
 * which a new submission may be created.
 */
export async function findExistingCrmEvent(
  db: SupabaseClient,
  args: { accountId: string; datasetId: string | null; metaLeadId: string; eventName: string },
): Promise<ExistingCrmEvent | null> {
  if (!args.datasetId || !args.metaLeadId.trim()) return null;
  const canonical = toCanonicalEventName(args.eventName) ?? (isCrmEventName(args.eventName) ? (args.eventName as CrmEventName) : null);
  const names = canonical ? canonicalEquivalents(canonical) : [args.eventName];
  const { data, error } = await db
    .from("meta_crm_events")
    .select("id, status, created_at, event_name")
    .eq("account_id", args.accountId)
    .eq("dataset_id", args.datasetId)
    .eq("meta_lead_id", args.metaLeadId.trim())
    .in("event_name", names)
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) throw error;
  const rows = ((data ?? []) as Array<{ id: unknown; status: unknown; created_at: unknown }>).filter(
    (r) => typeof r.id === "string" && r.id !== "",
  );
  if (rows.length === 0) return null;
  const rank = (s: unknown): number =>
    s === "sent" ? 0 : s === "pending" ? 1 : s === "failed" ? 2 : s === "skipped" ? 3 : 4;
  rows.sort((a, b) => {
    const byStatus = rank(a.status) - rank(b.status);
    if (byStatus !== 0) return byStatus;
    return String(b.created_at ?? "") < String(a.created_at ?? "") ? -1 : 1;
  });
  const winner = rows[0];
  return {
    id: winner.id as string,
    status: typeof winner.status === "string" ? winner.status : "pending",
  };
}

export type EnqueueOutcome =
  | { enqueued: true; eventId: string; deduplicated: boolean }
  | { enqueued: false; reason: "unchanged" | "unmapped" | "disabled" | "no_meta_lead" | "table_not_selected" };

/**
 * Atomic claim RPC name (migration 185). Acquires the
 * (account, dataset, Meta lead, event) claim and inserts the
 * ledger row in ONE transaction; concurrent callers serialize
 * on the claim PK.
 */
const ENQUEUE_CLAIM_RPC = "enqueue_meta_crm_event";

/** True when an error means the claim RPC is not deployed yet. */
function isMissingClaimRpc(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "42883" || code === "PGRST202") return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && message.includes(ENQUEUE_CLAIM_RPC);
}

/**
 * Single-transaction claim + insert via `enqueue_meta_crm_event`.
 * Returns the outcome, or null when the RPC is not deployed
 * (pre-185 database) so callers fall back to the legacy direct
 * insert. Unexpected failures throw — never silently duplicate.
 */
async function tryEnqueueViaClaimRpc(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string | null;
    runId: string;
    submissionId: string;
    metaLeadId: string;
    eventName: string;
    fromQuality: string;
    toQuality: string;
    eventTimeIso: string;
    datasetId: string;
  },
): Promise<EnqueueOutcome | null> {
  let data: unknown;
  let error: unknown;
  try {
    // Older doubles/clients may not expose rpc at all (pre-185
    // database or minimal fakes) — fall back to the legacy path.
    const rpcFn = (db as unknown as { rpc?: unknown }).rpc;
    if (typeof rpcFn !== "function") return null;
    const res = await db.rpc(ENQUEUE_CLAIM_RPC, {
      p_account_id: args.accountId,
      p_flow_id: args.flowId,
      p_flow_run_id: args.runId,
      p_submission_id: args.submissionId,
      p_meta_lead_id: args.metaLeadId,
      p_event_name: args.eventName,
      p_from_quality: args.fromQuality,
      p_to_quality: args.toQuality,
      p_event_time: args.eventTimeIso,
      p_dataset_id: args.datasetId,
    });
    data = (res as { data?: unknown }).data;
    error = (res as { error?: unknown }).error;
  } catch (err) {
    if (isMissingClaimRpc(err)) return null;
    if (isMissingCanonicalEventNames(err)) throw canonicalNamesStorageError();
    throw err;
  }
  if (error) {
    if (isMissingClaimRpc(error)) return null;
    if (isMissingCanonicalEventNames(error)) throw canonicalNamesStorageError();
    throw error;
  }
  const row = (Array.isArray(data) ? data[0] : data) as {
    event_id?: unknown;
    deduplicated?: unknown;
  } | null;
  if (!row || typeof row.event_id !== "string" || row.event_id === "") {
    throw new Error("Failed to enqueue CRM event.");
  }
  return { enqueued: true, eventId: row.event_id, deduplicated: row.deduplicated === true };
}

/**
 * Transmission guard for the drain: historical duplicates are
 * preserved in the ledger, so a row must never be transmitted
 * when an equivalent event was already sent — or when this row
 * is not the canonical claim for its identity. Returns the id
 * of the surviving event when this row must stand down, else
 * null. Read-only; the caller marks the stood-down row skipped
 * with an explicit duplicate reason (history preserved, no Meta
 * call). Missing claim infrastructure (pre-185) degrades to
 * the sent-check only — never blocks legitimate sends.
 */
async function findDuplicateTransmission(
  db: SupabaseClient,
  row: Pick<CrmEventRow, "id" | "account_id" | "dataset_id" | "meta_lead_id" | "event_name">,
): Promise<string | null> {
  const datasetId = typeof row.dataset_id === "string" ? row.dataset_id : "";
  const metaLeadId = typeof row.meta_lead_id === "string" ? row.meta_lead_id.trim() : "";
  if (!datasetId || !metaLeadId) return null;
  const canonical = toCanonicalEventName(row.event_name) ?? (isCrmEventName(row.event_name) ? (row.event_name as CrmEventName) : null);
  const names = canonical ? canonicalEquivalents(canonical) : [row.event_name];
  const { data: sentRows, error: sentErr } = await db
    .from("meta_crm_events")
    .select("id, event_name")
    .eq("account_id", row.account_id)
    .eq("dataset_id", datasetId)
    .eq("meta_lead_id", metaLeadId)
    .in("event_name", names)
    .eq("status", "sent")
    .limit(5);
  if (!sentErr) {
    const dup = ((sentRows ?? []) as Array<{ id?: unknown }>).find(
      (r) => typeof r.id === "string" && r.id !== "" && r.id !== row.id,
    );
    if (dup) return dup.id as string;
  }
  try {
    const { data: claim, error: claimErr } = await db
      .from("meta_crm_event_claims")
      .select("canonical_event_id")
      .eq("account_id", row.account_id)
      .eq("dataset_id", datasetId)
      .eq("meta_lead_id", metaLeadId)
      .eq("event_name", row.event_name)
      .maybeSingle();
    if (claimErr) return null;
    const canonical = (claim as { canonical_event_id?: unknown } | null)?.canonical_event_id;
    if (typeof canonical !== "string" || canonical === "" || canonical === row.id) return null;
    const { data: canonRow, error: canonErr } = await db
      .from("meta_crm_events")
      .select("id, status")
      .eq("id", canonical)
      .maybeSingle();
    if (canonErr) return null;
    const status = (canonRow as { status?: unknown } | null)?.status;
    if (status === "pending" || status === "sent") return canonical;
  } catch {
    return null;
  }
  return null;
}

export type AutoLeadOutcome =
  | { enqueued: true; eventId: string; deduplicated: boolean }
  | { enqueued: false; reason: "auto_send_off" | "disabled" | "no_token" | "no_meta_lead" | "table_not_selected" };

/**
 * Opt-in automatic initial `Lead` event for a newly received Meta
 * Instant Form lead. Enqueues exactly one ledger row per lead
 * (from "" to "Lead"); webhook retries and reprocessing collapse
 * via the ledger UNIQUE key to `deduplicated`. Returns without
 * writing when the workspace has not opted in (`auto_send_off`),
 * feedback is disabled/unconfigured (`disabled`), or no dedicated
 * CRM token is stored (`no_token`). Never throws for any of those
 * gates — only for unexpected database failures, which callers
 * isolate so lead capture is unaffected. The dedicated CRM token
 * is resolved (not merely presence-checked) so a corrupt row fails
 * closed here instead of at send time.
 */
export async function maybeEnqueueInitialLeadEvent(
  db: SupabaseClient,
  args: { accountId: string; flowId: string | null; runId: string; eventTimeIso: string },
): Promise<AutoLeadOutcome> {
  let config: CrmFeedbackConfig | null;
  try {
    config = await getCrmFeedbackConfig(db, args.accountId);
  } catch (err) {
    // A missing auto_send_lead column (migration 177 not applied)
    // means the opt-in cannot exist yet — treat as opted out, and
    // never let a schema gap fail lead capture.
    if (isMissingConfigColumn(err, "auto_send_lead")) return { enqueued: false, reason: "auto_send_off" };
    throw err;
  }
  if (!config?.auto_send_lead) return { enqueued: false, reason: "auto_send_off" };
  if (!config.enabled || !config.dataset_id) return { enqueued: false, reason: "disabled" };
  try {
    await getCrmAccessToken(db, args.accountId);
  } catch {
    return { enqueued: false, reason: "no_token" };
  }
  const outcome = await enqueueLeadQualityEvent(db, {
    accountId: args.accountId,
    flowId: args.flowId,
    runId: args.runId,
    fromQuality: "",
    toQuality: "Lead",
    eventTimeIso: args.eventTimeIso,
    actorUserId: null,
  });
  if (!outcome.enqueued) {
    // Preserve the precise downstream reason: an unmapped status
    // or an unselected table is not a generic "disabled".
    if (outcome.reason === "no_meta_lead" || outcome.reason === "table_not_selected") {
      return { enqueued: false as const, reason: outcome.reason };
    }
    return { enqueued: false as const, reason: "disabled" as const };
  }
  return outcome;
}

/**
 * Enqueue one CRM event for a genuine quality transition. Returns
 * without writing when: nothing changed, the value maps to no
 * event, feedback is disabled/unconfigured, or the run has no
 * original Meta Lead ID (non-Meta leads keep internal status
 * only — never fabricated). Never throws for missing config.
 */
export async function enqueueLeadQualityEvent(
  db: SupabaseClient,
  args: EnqueueLeadQualityEventArgs,
): Promise<EnqueueOutcome> {
  const from = (args.fromQuality ?? "").trim();
  const to = (args.toQuality ?? "").trim();
  if (from.toLowerCase() === to.toLowerCase()) return { enqueued: false, reason: "unchanged" };

  const eventName = leadQualityToEvent(to);
  if (!eventName) return { enqueued: false, reason: "unmapped" };

  // Only Meta Instant Form leads carry the original lead id.
  const { data: sub, error: subErr } = await db
    .from("meta_lead_submissions")
    .select("id, meta_lead_id")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (subErr) throw subErr;
  const submission = sub as { id: string; meta_lead_id: string } | null;
  if (!submission || !submission.meta_lead_id.trim()) {
    return { enqueued: false, reason: "no_meta_lead" };
  }

  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id) {
    return { enqueued: false, reason: "disabled" };
  }

  // Table allowlist: only leads from selected Workspace tables
  // may enqueue (automatic and manual alike). Unconfigured (NULL)
  // or pre-migration configs stay unrestricted; an explicit
  // selection (even empty) is enforced by stable flow id.
  if (!(await isFlowAllowedForCrm(db, args.accountId, args.flowId))) {
    return { enqueued: false, reason: "table_not_selected" };
  }

  // Cross-table duplicate prevention: one dataset + one Meta lead
  // + one event name = at most one submission, regardless of
  // table or run. A prior row in ANY state blocks a fresh insert
  // (pending/sent must not duplicate; failed/skipped go through
  // the controlled retry of the existing row, never a new row).
  // Advisory fast path — the atomic decision happens inside
  // `enqueue_meta_crm_event()`, which claims the identity and
  // inserts the event in ONE transaction so concurrent
  // submissions serialize on the claim PK.
  const crossTable = await findExistingCrmEvent(db, {
    accountId: args.accountId,
    datasetId: config.dataset_id,
    metaLeadId: submission.meta_lead_id,
    eventName,
  });
  if (crossTable) {
    return { enqueued: true, eventId: crossTable.id, deduplicated: true };
  }

  // Atomic claim + insert (migration 185). Falls back to the
  // legacy direct insert only when the RPC does not exist yet
  // (pre-185 database): the advisory check above plus the
  // per-run ledger key still apply there.
  const viaClaim = await tryEnqueueViaClaimRpc(db, {
    accountId: args.accountId,
    flowId: args.flowId,
    runId: args.runId,
    submissionId: submission.id,
    metaLeadId: submission.meta_lead_id,
    eventName,
    fromQuality: from,
    toQuality: to,
    eventTimeIso: args.eventTimeIso,
    datasetId: config.dataset_id,
  });
  if (viaClaim) {
    // Fresh rows carry the confirmed snapshot so the drain sends
    // the previewed bytes identically. Deduplicated repeats keep
    // the first writer's snapshot (deterministic inputs anyway).
    if (
      viaClaim.enqueued &&
      !viaClaim.deduplicated &&
      args.payloadSnapshot &&
      args.payloadHash
    ) {
      await persistEventPayloadSnapshot(db, {
        eventId: viaClaim.eventId,
        accountId: args.accountId,
        payloadSnapshot: args.payloadSnapshot,
        payloadHash: args.payloadHash,
      });
    }
    return viaClaim;
  }

  const { data, error } = await db
    .from("meta_crm_events")
    .insert({
      account_id: args.accountId,
      flow_id: args.flowId,
      flow_run_id: args.runId,
      submission_id: submission.id,
      meta_lead_id: submission.meta_lead_id,
      event_name: eventName,
      from_quality: from,
      to_quality: to,
      event_time: args.eventTimeIso,
      dataset_id: config.dataset_id,
    })
    .select("id")
    .single();
  if (!error && data) {
    const eventId = (data as { id: string }).id;
    if (args.payloadSnapshot && args.payloadHash) {
      await persistEventPayloadSnapshot(db, {
        eventId,
        accountId: args.accountId,
        payloadSnapshot: args.payloadSnapshot,
        payloadHash: args.payloadHash,
      });
    }
    return { enqueued: true, eventId, deduplicated: false };
  }
  if (error && isUniqueViolation(error)) {
    const { data: existing } = await db
      .from("meta_crm_events")
      .select("id")
      .eq("account_id", args.accountId)
      .eq("flow_run_id", args.runId)
      .eq("event_name", eventName)
      .eq("from_quality", from)
      .eq("to_quality", to)
      .maybeSingle();
    if (existing) {
      return { enqueued: true, eventId: (existing as { id: string }).id, deduplicated: true };
    }
  }
  if (isMissingCanonicalEventNames(error)) throw canonicalNamesStorageError();
  throw error ?? new Error("Failed to enqueue CRM event.");
}

// ---------- first-time workspace send -------------------------

/**
 * First-time Workspace send plan for one lead + canonical event to
 * the account's CURRENT dataset. Read-only: never writes, never
 * touches Meta. Used by the Workspace dropdown's explicit send
 * path so a missing previous delivery can never block a first
 * submission.
 *
 * Outcomes:
 *   * blocked — misconfiguration (disabled, unmapped, no Meta
 *     lead, table not selected, no token, run not found). Nothing
 *     may be enqueued; the caller must surface `reason`/`message`.
 *   * ledger-exists — a row already tracks this identity for Y.
 *     Never creates another row; the caller reports the recorded
 *     `deliveryStatus` (sent/pending/failed/skipped) instead.
 *   * replay — a SENT occurrence exists under another dataset.
 *     The caller must use the audited replay path
 *     (`enqueueReplay`) so the original timestamp/transition is
 *     preserved and the new delivery gets its own record.
 *   * fresh — no Y delivery and no historical sent occurrence.
 *     The caller may create one new ledger row for Y via
 *     `enqueueFreshWorkspaceEvent`.
 */
export type WorkspaceSendPlan =
  | { kind: "blocked"; reason: "missing_params" | "unmapped" | "run_not_found" | "no_meta_lead" | "disabled" | "table_not_selected" | "no_token"; message: string; currentDatasetId: string | null; metaLeadId: string | null }
  | { kind: "ledger-exists"; eventId: string; deliveryStatus: "sent" | "pending" | "failed" | "skipped"; currentDatasetId: string; metaLeadId: string }
  | { kind: "replay"; originalEventId: string; currentDatasetId: string; metaLeadId: string }
  | {
      kind: "fresh";
      currentDatasetId: string;
      metaLeadId: string;
      submissionId: string;
      eventName: CrmEventName;
      fromQuality: string;
      toQuality: string;
    };

/**
 * Resolve the Meta lead id + submission id for one run. Returns
 * null when the run has no Instant Form submission (non-Meta
 * lead) — never fabricates an identifier.
 */
async function resolveWorkspaceSubmission(
  db: SupabaseClient,
  args: { accountId: string; flowId: string; runId: string },
): Promise<{ ok: true; submissionId: string; metaLeadId: string } | { ok: false; reason: "run_not_found" | "no_meta_lead" }> {
  const { data: run, error: runErr } = await db
    .from("flow_runs")
    .select("id")
    .eq("id", args.runId)
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId)
    .maybeSingle();
  if (runErr) throw runErr;
  if (!run) return { ok: false, reason: "run_not_found" };
  const { data: sub, error: subErr } = await db
    .from("meta_lead_submissions")
    .select("id, meta_lead_id")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (subErr) throw subErr;
  const submission = sub as { id: string; meta_lead_id: string } | null;
  if (!submission || !submission.meta_lead_id.trim()) {
    return { ok: false, reason: "no_meta_lead" };
  }
  return { ok: true, submissionId: submission.id, metaLeadId: submission.meta_lead_id.trim() };
}

/**
 * Latest recorded `to_quality` for one lead (any dataset, any
 * status, newest first). Used as the honest `from_quality` when
 * creating a first-time row — the lead's own history, never an
 * invented transition. Falls back to "" (implicit initial) when
 * the lead has no recorded quality yet.
 */
async function resolveLatestLeadQuality(
  db: SupabaseClient,
  args: { accountId: string; metaLeadId: string },
): Promise<string> {
  const { data, error } = await db
    .from("meta_crm_events")
    .select("to_quality, created_at")
    .eq("account_id", args.accountId)
    .eq("meta_lead_id", args.metaLeadId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const to = (data as { to_quality?: unknown } | null)?.to_quality;
  return typeof to === "string" ? to : "";
}

export async function planWorkspaceSend(
  db: SupabaseClient,
  args: { accountId: string; flowId: string; runId: string; eventName: string; displayValue?: string },
): Promise<WorkspaceSendPlan> {
  const flowId = args.flowId.trim();
  const runId = args.runId.trim();
  if (!flowId || !runId) {
    return { kind: "blocked", reason: "missing_params", message: "Lead reference is missing.", currentDatasetId: null, metaLeadId: null };
  }
  if (!isCrmEventName(args.eventName)) {
    return { kind: "blocked", reason: "unmapped", message: "This status does not map to a Meta event.", currentDatasetId: null, metaLeadId: null };
  }
  const eventName = args.eventName as CrmEventName;

  const resolved = await resolveWorkspaceSubmission(db, { accountId: args.accountId, flowId, runId });
  if (!resolved.ok) {
    return {
      kind: "blocked",
      reason: resolved.reason,
      message:
        resolved.reason === "run_not_found"
          ? "Lead not found for this workspace."
          : "This lead has no Meta Lead ID and cannot be sent to Meta.",
      currentDatasetId: null,
      metaLeadId: null,
    };
  }
  const { metaLeadId, submissionId } = resolved;

  const config = await getCrmFeedbackConfig(db, args.accountId);
  const datasetY =
    config && typeof config.dataset_id === "string" && config.dataset_id !== ""
      ? config.dataset_id
      : null;
  if (!config || !config.enabled || !datasetY) {
    return { kind: "blocked", reason: "disabled", message: "CRM feedback is disabled or has no dataset configured.", currentDatasetId: datasetY, metaLeadId };
  }
  if (!(await isFlowAllowedForCrm(db, args.accountId, flowId))) {
    return { kind: "blocked", reason: "table_not_selected", message: TABLE_NOT_SELECTED_MESSAGE, currentDatasetId: datasetY, metaLeadId };
  }
  try {
    await getCrmAccessToken(db, args.accountId);
  } catch {
    return { kind: "blocked", reason: "no_token", message: "No Meta CRM access token is configured for this workspace.", currentDatasetId: datasetY, metaLeadId };
  }

  // An existing Y delivery (any status) always wins over a new
  // row — report it so the caller never duplicates it.
  const existing = await findExistingCrmEvent(db, {
    accountId: args.accountId,
    datasetId: datasetY,
    metaLeadId,
    eventName,
  });
  if (existing) {
    const status = (["sent", "pending", "failed", "skipped"] as const).includes(existing.status as "sent")
      ? (existing.status as "sent" | "pending" | "failed" | "skipped")
      : "pending";
    return { kind: "ledger-exists", eventId: existing.id, deliveryStatus: status, currentDatasetId: datasetY, metaLeadId };
  }

  // A SENT occurrence under another dataset makes this a replay,
  // preserving the original timestamp and transition.
  const names = canonicalEquivalents(eventName);
  const { data: hist, error: histErr } = await db
    .from("meta_crm_events")
    .select("id, dataset_id")
    .eq("account_id", args.accountId)
    .eq("meta_lead_id", metaLeadId)
    .in("event_name", names)
    .eq("status", "sent")
    .order("created_at", { ascending: false })
    .limit(10);
  if (histErr) throw histErr;
  const other = (((hist ?? []) as Array<Record<string, unknown>>).find(
    (r) => typeof r.id === "string" && r.id !== "" && typeof r.dataset_id === "string" && r.dataset_id !== datasetY,
  ) as { id: string } | undefined);
  if (other) {
    return { kind: "replay", originalEventId: other.id, currentDatasetId: datasetY, metaLeadId };
  }

  // First-time delivery: no Y row and no historical sent row.
  // Chain from_quality off the lead's own recorded history so the
  // new row stays honest without inventing a transition.
  const fromQuality = await resolveLatestLeadQuality(db, { accountId: args.accountId, metaLeadId });
  const toQuality = (args.displayValue ?? "").trim() || eventName;
  return {
    kind: "fresh",
    currentDatasetId: datasetY,
    metaLeadId,
    submissionId,
    eventName,
    fromQuality,
    toQuality,
  };
}

export type FreshWorkspaceOutcome =
  | { enqueued: true; eventId: string; deduplicated: boolean }
  | { enqueued: false; reason: "has_history"; originalEventId: string }
  | { enqueued: false; reason: "unchanged" | "unmapped" | "disabled" | "no_meta_lead" | "table_not_selected" | "run_not_found" };

/**
 * Create one new ledger row for a first-time Workspace delivery
 * to the current dataset. Re-checks every gate (submission,
 * config, table, existing Y delivery) so concurrent callers
 * cannot duplicate: the atomic claim RPC is the final arbiter
 * and repeats collapse to the canonical row as deduplicated.
 * When a historical sent occurrence appears meanwhile, refuses
 * with `has_history` so the caller takes the replay path
 * instead of fabricating a parallel history.
 */
export async function enqueueFreshWorkspaceEvent(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string | null;
    runId: string;
    eventName: string;
    displayValue?: string;
    eventTimeIso?: string;
    actorUserId: string | null;
    /**
     * Confirmed exact-payload snapshot (from a verified preview
     * token). Persisted on the fresh row so the drain transmits
     * the previewed bytes identically. Omitted for legacy callers
     * (drain rebuilds as before).
     */
    payloadSnapshot?: CrmRequestBody | null;
    /** SHA-256 over the exact wire bytes of `payloadSnapshot`. */
    payloadHash?: string | null;
  },
): Promise<FreshWorkspaceOutcome> {
  if (!isCrmEventName(args.eventName)) return { enqueued: false, reason: "unmapped" };
  const eventName = args.eventName as CrmEventName;
  const flowId = typeof args.flowId === "string" ? args.flowId : null;

  const { data: sub, error: subErr } = await db
    .from("meta_lead_submissions")
    .select("id, meta_lead_id, flow_run_id")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", args.runId)
    .maybeSingle();
  if (subErr) throw subErr;
  const submission = sub as { id: string; meta_lead_id: string } | null;
  if (!submission || !submission.meta_lead_id.trim()) {
    return { enqueued: false, reason: "no_meta_lead" };
  }
  const metaLeadId = submission.meta_lead_id.trim();

  const config = await getCrmFeedbackConfig(db, args.accountId);
  if (!config || !config.enabled || !config.dataset_id) {
    return { enqueued: false, reason: "disabled" };
  }
  if (!(await isFlowAllowedForCrm(db, args.accountId, flowId))) {
    return { enqueued: false, reason: "table_not_selected" };
  }

  const existing = await findExistingCrmEvent(db, {
    accountId: args.accountId,
    datasetId: config.dataset_id,
    metaLeadId,
    eventName,
  });
  if (existing) {
    return { enqueued: true, eventId: existing.id, deduplicated: true };
  }

  // A historical sent row appearing now means the replay path
  // owns this delivery — do not fabricate a parallel history.
  const names = canonicalEquivalents(eventName);
  const { data: hist, error: histErr } = await db
    .from("meta_crm_events")
    .select("id, dataset_id")
    .eq("account_id", args.accountId)
    .eq("meta_lead_id", metaLeadId)
    .in("event_name", names)
    .eq("status", "sent")
    .order("created_at", { ascending: false })
    .limit(10);
  if (histErr) throw histErr;
  const other = ((hist ?? []) as Array<Record<string, unknown>>).find(
    (r) =>
      typeof r.id === "string" &&
      r.id !== "" &&
      typeof r.dataset_id === "string" &&
      r.dataset_id !== config.dataset_id,
  ) as { id: string } | undefined;
  if (other) return { enqueued: false, reason: "has_history", originalEventId: other.id };

  const fromQuality = await resolveLatestLeadQuality(db, { accountId: args.accountId, metaLeadId });
  const toQuality = (args.displayValue ?? "").trim() || eventName;
  if (fromQuality.toLowerCase() === toQuality.toLowerCase()) {
    return { enqueued: false, reason: "unchanged" };
  }
  const eventTimeIso = args.eventTimeIso ?? new Date().toISOString();

  const viaClaim = await tryEnqueueViaClaimRpc(db, {
    accountId: args.accountId,
    flowId,
    runId: args.runId,
    submissionId: submission.id,
    metaLeadId,
    eventName,
    fromQuality,
    toQuality,
    eventTimeIso,
    datasetId: config.dataset_id,
  });
  if (viaClaim) {
    if (
      viaClaim.enqueued &&
      !viaClaim.deduplicated &&
      args.payloadSnapshot &&
      args.payloadHash
    ) {
      await persistEventPayloadSnapshot(db, {
        eventId: viaClaim.eventId,
        accountId: args.accountId,
        payloadSnapshot: args.payloadSnapshot,
        payloadHash: args.payloadHash,
      });
    }
    return viaClaim;
  }

  const { data, error } = await db
    .from("meta_crm_events")
    .insert({
      account_id: args.accountId,
      flow_id: flowId,
      flow_run_id: args.runId,
      submission_id: submission.id,
      meta_lead_id: metaLeadId,
      event_name: eventName,
      from_quality: fromQuality,
      to_quality: toQuality,
      event_time: eventTimeIso,
      dataset_id: config.dataset_id,
    })
    .select("id")
    .single();
  if (!error && data) {
    const eventId = (data as { id: string }).id;
    if (args.payloadSnapshot && args.payloadHash) {
      await persistEventPayloadSnapshot(db, {
        eventId,
        accountId: args.accountId,
        payloadSnapshot: args.payloadSnapshot,
        payloadHash: args.payloadHash,
      });
    }
    return { enqueued: true, eventId, deduplicated: false };
  }
  if (error && isUniqueViolation(error)) {
    const dup = await findExistingCrmEvent(db, {
      accountId: args.accountId,
      datasetId: config.dataset_id,
      metaLeadId,
      eventName,
    });
    if (dup) return { enqueued: true, eventId: dup.id, deduplicated: true };
  }
  if (isMissingCanonicalEventNames(error)) throw canonicalNamesStorageError();
  throw error ?? new Error("Failed to enqueue CRM event.");
}

/** Bounded exponential backoff: 1m, 2m, 4m … capped at 30m. */
export function crmRetryDelayMs(attempt: number): number {
  const step = Math.max(0, attempt - 1);
  return Math.min(60_000 * 2 ** step, 30 * 60_000);
}

export const CRM_MAX_ATTEMPTS = 8;
export const CRM_DRAIN_LIMIT = 20;

export interface CrmDrainResult {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Send due pending events. Per-row isolated: one row's failure
 * never affects others. Retries resend the identical stored
 * payload (same occurrence, same transition); no `event_id` is
 * ever sent to Meta — the row's event_uuid stays internal.
 * Terminal states: sent / failed (attempts spent) /
 * skipped (feedback disabled or misconfigured at send time).
 */
export async function drainCrmEventsQueue(
  db: SupabaseClient,
  opts: { limit?: number; onlyAccountId?: string; fetchImpl?: typeof fetch; eventIds?: string[] } = {},
): Promise<CrmDrainResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? CRM_DRAIN_LIMIT, 100));
  const out: CrmDrainResult = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
  let query = db
    .from("meta_crm_events")
    .select("*")
    .eq("status", "pending")
    .lte("next_retry_at", new Date().toISOString())
    .order("next_retry_at", { ascending: true })
    .limit(limit);
  if (opts.onlyAccountId) query = query.eq("account_id", opts.onlyAccountId);
  // Targeted drain for manual sends: restrict to specific rows while
  // keeping the pending-only gate, so an already-sent duplicate can
  // never be re-sent by a concurrent manual click.
  if (opts.eventIds && opts.eventIds.length > 0) {
    query = query.in("id", opts.eventIds.slice(0, 100));
  }
  const { data, error } = await query;
  if (error) throw error;
  const rows = ((data ?? []) as CrmEventRow[]).filter((r) => typeof r.id === "string");
  if (rows.length === 0) return out;

  // Attribute rows whose flow was nulled (flow deleted) back to
  // their run's flow in ONE batched read — never N+1. Rows that
  // stay unattributable keep their stored flow (possibly null)
  // and are decided by the allowlist check below.
  const missingFlowRunIds = [
    ...new Set(
      rows
        .filter((r) => typeof r.flow_id !== "string" || r.flow_id === "")
        .map((r) => r.flow_run_id)
        .filter((v): v is string => typeof v === "string" && v !== ""),
    ),
  ];
  const flowIdByRun = new Map<string, string>();
  if (missingFlowRunIds.length > 0) {
    const { data: runRows, error: runErr } = await db
      .from("flow_runs")
      .select("id, flow_id")
      .in("id", missingFlowRunIds);
    if (runErr) throw runErr;
    for (const r of ((runRows ?? []) as Array<{ id: unknown; flow_id: unknown }>)) {
      if (typeof r.id === "string" && typeof r.flow_id === "string") {
        flowIdByRun.set(r.id, r.flow_id);
      }
    }
  }

  for (const row of rows) {
    out.attempted += 1;
    try {
      const config = await getCrmFeedbackConfig(db, row.account_id);
      if (!config || !config.enabled || !config.dataset_id) {
        await db
          .from("meta_crm_events")
          .update({
            status: "skipped",
            last_error: "CRM feedback disabled or unconfigured at send time.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      // Table allowlist re-check at delivery time: a table
      // deselected after enqueue must not deliver. Unconfigured
      // (NULL) or pre-migration configs stay unrestricted;
      // previously sent rows are history and never revisited
      // (pending-only selection above).
      const rowFlowId =
        typeof row.flow_id === "string" && row.flow_id !== ""
          ? row.flow_id
          : typeof row.flow_run_id === "string"
            ? (flowIdByRun.get(row.flow_run_id) ?? null)
            : null;
      if (!(await isFlowAllowedForCrm(db, row.account_id, rowFlowId))) {
        await db
          .from("meta_crm_events")
          .update({
            status: "skipped",
            last_error: TABLE_NOT_SELECTED_MESSAGE,
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      // Cross-table transmission guard (historical duplicates are
      // preserved, never deleted): stand down when an equivalent
      // event was already sent, or when this row is not the
      // canonical claim for its identity. The row keeps its full
      // history with an explicit duplicate reason — no Meta call.
      const duplicateOf = await findDuplicateTransmission(db, row);
      if (duplicateOf) {
        await db
          .from("meta_crm_events")
          .update({
            status: "skipped",
            last_error: `Duplicate of event ${duplicateOf}; original transmission preserved — not re-sent.`.slice(
              0,
              500,
            ),
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        out.skipped += 1;
        continue;
      }
      // Authentication: the workspace's dedicated Meta CRM access
      // token ONLY. The Meta Lead Ads connection token is never
      // consulted here — no fallback, no mixing across workspaces
      // (every query is account-scoped). A missing token parks the
      // row as skipped with a meaningful message (it can never
      // succeed on retry until a token is configured).
      let token: string;
      try {
        token = await getCrmAccessToken(db, row.account_id);
      } catch (err) {
        if (err instanceof MetaCrmError && err.code === "invalid_input") {
          await db
            .from("meta_crm_events")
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
      let response: unknown = null;
      try {
        // Exact-payload delivery: a confirmed snapshot (stored at
        // preview-confirm time) is transmitted byte-identically —
        // never rebuilt, so post-confirm contact edits can never
        // alter the previewed bytes. Legacy rows (NULL snapshot)
        // rebuild deterministically from the stored occurrence +
        // identity, exactly as before.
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
            datasetId: config.dataset_id,
            accessToken: token,
            requestBody: verdict.requestBody,
            fetchImpl: opts.fetchImpl ?? fetch,
          }));
        } else {
          // Built inside the guarded section: a builder rejection
          // (bad id, bad time) lands in the invalid_input branch
          // below (skipped), never in the retry loop. Legacy rows
          // (InterestedLead, etc.) are canonicalized here so every
          // new Meta submission uses the exact five names above;
          // the ledger row itself stays byte-identical.
          const canonical =
            toCanonicalEventName(row.event_name) ??
            (isCrmEventName(row.event_name) ? (row.event_name as CrmEventName) : null);
          if (!canonical) {
            throw new MetaCrmError({
              code: "invalid_input",
              message: "Historical event has no canonical equivalent and cannot be submitted.",
              status: 400,
            });
          }
          const payload = buildCrmEventPayload({
            eventName: canonical,
            eventTimeIso: row.event_time,
            metaLeadId: row.meta_lead_id,
            // Matching identifiers are resolved from the lead at send
            // time (same resolver the preview uses) — the ledger row
            // keeps the occurrence + identity, never raw PII. The
            // row's event_uuid is intentionally NOT passed: it stays
            // internal and never reaches Meta.
            match: await resolveRowMatchHashes(db, row),
            // Canonical in, configured outbound name out: initial
            // Lead rows send as "initial_lead" only where opted in.
            initialEventName: normalizeInitialEventName(config.initial_event_name),
          });
          ({ response } = await sendCrmEvent({
            datasetId: config.dataset_id,
            accessToken: token,
            payload,
            fetchImpl: opts.fetchImpl ?? fetch,
          }));
        }
      } catch (err) {
        if (err instanceof MetaCrmError) {
          // Invalid input (bad id, bad time) can never succeed on
          // retry — park the row as skipped with the reason instead
          // of burning all attempts. Auth/permission failures still
          // retry until attempts are spent (the token may be
          // refreshed or re-granted).
          if (err.code === "invalid_input") {
            await db
              .from("meta_crm_events")
              .update({
                status: "skipped",
                last_error: err.message,
                updated_at: new Date().toISOString(),
              })
              .eq("id", row.id);
            out.skipped += 1;
            continue;
          }
          // Auth/permission failures still retry until attempts are
          // spent (the token may be refreshed or re-granted); the
          // diagnostic is preserved on the row either way.
          await failRow(db, row, err.message, true);
          out.failed += 1;
          continue;
        }
        throw err;
      }
      await db
        .from("meta_crm_events")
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
        "[meta-crm] event drain row failed:",
        err instanceof Error ? err.message : err,
      );
      try {
        await failRow(db, row, "Unexpected delivery error.", true);
      } catch {
        // Best-effort only; the next sweep retries.
      }
      out.failed += 1;
    }
  }
  return out;
}

/**
 * Match hashes for one ledger row at drain time. Best-effort: a
 * resolver failure must never lose the valid lead_id match, so it
 * resolves to no extra identifiers (the payload still carries the
 * exact Meta Lead ID) rather than failing the row.
 */
async function resolveRowMatchHashes(
  db: SupabaseClient,
  row: CrmEventRow,
): Promise<{ em: string[]; ph: string[] }> {
  try {
    const match = await resolveLeadMatchHashes(db, {
      accountId: row.account_id ?? "",
      runId: row.flow_run_id ?? "",
    });
    return { em: match.em, ph: match.ph };
  } catch {
    return { em: [], ph: [] };
  }
}

async function failRow(
  db: SupabaseClient,
  row: CrmEventRow,
  message: string,
  retryable: boolean,
): Promise<void> {
  const attempt = row.attempts + 1;
  const willRetry = retryable && attempt < Math.min(row.max_attempts || CRM_MAX_ATTEMPTS, 32);
  await db
    .from("meta_crm_events")
    .update({
      status: willRetry ? "pending" : "failed",
      attempts: attempt,
      last_error: message.slice(0, 500),
      next_retry_at: new Date(Date.now() + crmRetryDelayMs(attempt)).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id);
}
