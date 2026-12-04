// ============================================================
// Meta Instant Form → WhatsApp Max CRM → Meta Conversions API
// lead-quality feedback (Feature: CRM event delivery).
//
// Canonical Lead Quality options (exact order):
//   Lead, Interested, Qualified, Booked, Junk
// Canonical Meta event_names are identical to the labels.
// Historical ledger rows may contain legacy identifiers
// (InterestedLead, QualifiedLead, BookingConfirmed,
// DisqualifiedLead) — preserved byte-identical in the database
// and normalized only at the presentation layer. New Meta
// submissions always use the five canonical names above.
//
// Meta Conversions API for CRM accepts free-form stage names
// (docs: "Your stage name, for example 'qualified'"; example
// payload uses "my lead stage"). The five canonical names are
// therefore compatible — no silent substitution.
//
// This module is pure (mapping + payload) plus one thin Meta
// sender; persistence and scheduling live in `./feedback`
// (durable outbox + cron drain), so unit tests never touch
// Supabase or the network.
// ============================================================

import { MetaCrmError } from "./datasets";

/** Canonical CRM event names — exact Meta `event_name` values for new submissions. */
export const CRM_EVENT_NAMES = [
  "Lead",
  "Interested",
  "Qualified",
  "Booked",
  "Junk",
] as const;

export type CrmEventName = (typeof CRM_EVENT_NAMES)[number];

/** Legacy identifiers retained in historical ledger rows (read-only). */
export const LEGACY_CRM_EVENT_NAMES = [
  "InterestedLead",
  "QualifiedLead",
  "BookingConfirmed",
  "DisqualifiedLead",
] as const;

export type LegacyCrmEventName =
  (typeof LEGACY_CRM_EVENT_NAMES)[number];

export function isCrmEventName(value: unknown): value is CrmEventName {
  return (
    typeof value === "string" &&
    (CRM_EVENT_NAMES as readonly string[]).includes(value)
  );
}

/**
 * Outbound Meta event_name for the initial CRM event. Internal
 * Lead Quality stage names stay canonical ("Lead") everywhere —
 * ledger rows, dropdowns, deduplication keys — while the wire
 * payload for an initial Lead may carry this custom name when the
 * workspace opts in via `initial_event_name`.
 */
export const INITIAL_LEAD_OUTBOUND_EVENT = "initial_lead" as const;

/** Any event_name the CRM may actually transmit to Meta. */
export type OutboundCrmEventName = CrmEventName | typeof INITIAL_LEAD_OUTBOUND_EVENT;

/** True for canonical names plus the initial-Lead outbound alias. */
export function isSendableEventName(
  value: unknown,
): value is OutboundCrmEventName {
  return (
    isCrmEventName(value) || value === INITIAL_LEAD_OUTBOUND_EVENT
  );
}

/**
 * Normalize a configured initial-event name. Only the exact
 * custom value opts in; anything else (including NULL from
 * pre-migration rows) falls back to the legacy standard "Lead".
 */
export function normalizeInitialEventName(
  value: unknown,
): "Lead" | typeof INITIAL_LEAD_OUTBOUND_EVENT {
  return value === INITIAL_LEAD_OUTBOUND_EVENT
    ? INITIAL_LEAD_OUTBOUND_EVENT
    : "Lead";
}

/**
 * Resolve the outbound Meta event_name for a canonical internal
 * event. Only a canonical initial "Lead" is ever remapped (and
 * only when the workspace opted in); every other event passes
 * through byte-identically.
 */
export function resolveOutboundEventName(
  canonical: CrmEventName,
  initialEventName?: string | null,
): OutboundCrmEventName {
  if (
    canonical === "Lead" &&
    normalizeInitialEventName(initialEventName) ===
      INITIAL_LEAD_OUTBOUND_EVENT
  ) {
    return INITIAL_LEAD_OUTBOUND_EVENT;
  }
  return canonical;
}

/** True for any known identifier, canonical or legacy (historical reads). */
export function isKnownCrmEventName(
  value: unknown,
): value is CrmEventName | LegacyCrmEventName {
  if (isCrmEventName(value)) return true;
  return (
    typeof value === "string" &&
    (LEGACY_CRM_EVENT_NAMES as readonly string[]).includes(value)
  );
}

/**
 * Legacy event_name → canonical display label (presentation only,
 * never written back to the database).
 */
export function legacyEventToDisplay(eventName: string): string {
  switch (eventName) {
    case "InterestedLead":
      return "Interested";
    case "QualifiedLead":
      return "Qualified";
    case "BookingConfirmed":
      return "Booked";
    case "DisqualifiedLead":
      return "Disqualified Lead";
    default:
      return eventName;
  }
}

/**
 * Legacy or historical event_name → canonical event for new
 * destination submissions. Returns null when no canonical
 * equivalent exists without verified business semantics
 * (DisqualifiedLead is never equated with Junk).
 */
export function toCanonicalEventName(
  eventName: string | null | undefined,
): CrmEventName | null {
  if (typeof eventName !== "string") return null;
  const v = eventName.trim();
  if ((CRM_EVENT_NAMES as readonly string[]).includes(v)) {
    return v as CrmEventName;
  }
  switch (v) {
    case "InterestedLead":
      return "Interested";
    case "QualifiedLead":
      return "Qualified";
    case "BookingConfirmed":
      return "Booked";
    case "Lead":
      return "Lead";
    case "initial_lead":
      // Outbound alias for the initial CRM event; always folds
      // back to the canonical internal "Lead".
      return "Lead";
    case "Junk":
      return "Junk";
    default:
      return null;
  }
}

/**
 * All stored event_name variants that represent the same business
 * occurrence as the canonical name (canonical + legacy). Used for
 * dataset-specific delivery lookups so an X-sent legacy row counts
 * toward Y status without rewriting history.
 */
export function canonicalEquivalents(canonical: CrmEventName): string[] {
  switch (canonical) {
    case "Interested":
      return ["Interested", "InterestedLead"];
    case "Qualified":
      return ["Qualified", "QualifiedLead"];
    case "Booked":
      return ["Booked", "BookingConfirmed"];
    case "Lead":
      // The outbound "initial_lead" alias counts as the same
      // business occurrence for delivery lookups, so an initial
      // event sent under either name suppresses the other.
      return ["Lead", "initial_lead"];
    case "Junk":
      return ["Junk"];
  }
}

/**
 * Stored "Lead Quality" display values, in dropdown order. Exactly
 * five canonical states, all user-selectable, including the
 * initial "Lead" — every send is manual (an explicit Send action),
 * so an explicitly saved "Lead" can never duplicate an automatic
 * event.
 */
export const LEAD_QUALITY_OPTIONS: readonly string[] = [
  "Lead",
  "Interested",
  "Qualified",
  "Booked",
  "Junk",
];

/** Display default for empty Lead Quality cells (provisioned rows). */
export const LEAD_QUALITY_DEFAULT_VALUE = "Lead";

/**
 * Tooltip explaining the column's CRM purpose (rendered next to
 * the Workspace column heading).
 */
export const LEAD_QUALITY_TOOLTIP =
  "Select the lead event you want to send to Meta.";

/**
 * Stored display value → canonical CRM event name. Exact,
 * case-insensitive match on the five canonical values. Legacy
 * display values ("Interested Lead", "Qualified Lead",
 * "Booking Confirmed") map forward to their canonical successors
 * so old saved rows can still submit without a database rewrite.
 * "Disqualified Lead" maps to null — never equated with Junk
 * without verified business semantics. Legacy or custom values
 * (Hot/Warm/Cold/Fake, …) map to null → no event is ever sent.
 */
export function leadQualityToEvent(value: string | null | undefined): CrmEventName | null {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "lead":
      return "Lead";
    case "interested":
    case "interested lead":
      return "Interested";
    case "qualified":
    case "qualified lead":
      return "Qualified";
    case "booked":
    case "booking confirmed":
      return "Booked";
    case "junk":
      return "Junk";
    default:
      return null;
  }
}

/** CAPI action_source for CRM-originated events. */
export const CRM_ACTION_SOURCE = "system_generated";

/**
 * CRM tool name reported in custom_data.lead_event_source (REQUIRED
 * by the Conversion Leads payload spec: "the name of the tool where
 * the leads are coming from").
 */
export const CRM_LEAD_EVENT_SOURCE = "Leadfix";

/** custom_data.event_source value REQUIRED for Conversion Leads events. */
export const CRM_EVENT_SOURCE = "crm";

/** Graph version for CRM event sends (same pin as dataset creation). */
export { META_CRM_GRAPH_VERSION } from "./datasets";

export function buildCrmEventsUrl(datasetId: string): string {
  // NOTE: dataset ids are numeric strings; keep as text (no Number()).
  // Documented send path: POST graph.facebook.com/{VERSION}/{DATASET_ID}/events
  return `https://graph.facebook.com/v27.0/${datasetId.trim()}/events`;
}

export interface CrmUserData {
  /**
   * Exact Meta Lead ID digits (un-hashed — Meta matches CRM events
   * on it verbatim). Kept as the exact digit string in memory so
   * no precision is ever lost; the JSON serializer emits it as a
   * JSON number (Meta's documented integer type) whenever the
   * digits convert to a JS number with zero precision loss, and
   * preserves the exact digit string otherwise.
   */
  lead_id: string;
  /** SHA-256 hex of the Meta-normalized email (server-hashed). */
  em?: string[];
  /** SHA-256 hex of the Meta-normalized phone (server-hashed). */
  ph?: string[];
}

export interface CrmEventPayload {
  event_name: OutboundCrmEventName;
  /** Unix seconds — the actual business-event (stage-change) time, never fabricated. */
  event_time: number;
  action_source: typeof CRM_ACTION_SOURCE;
  user_data: CrmUserData;
  /**
   * REQUIRED by the Conversion Leads payload spec: the CRM tool
   * name plus event_source "crm". Without these, Meta cannot
   * attribute the event to Conversion Leads optimization.
   */
  custom_data: { lead_event_source: string; event_source: "crm" };
  /**
   * NOTE: no `event_id` is sent to Meta, by product decision.
   * Duplicate prevention is enforced application-side by the
   * durable ledger (UNIQUE per transition + targeted pending-only
   * drain), and every row keeps its internal `event_uuid` for
   * history, retries, and auditing — it just never leaves our
   * servers. Trade-off: Meta-side dedup of an uncertain/retried
   * delivery is weaker, so the drain only retries genuinely
   * unacknowledged rows.
   */
}

/**
 * Outgoing Conversions API request body for CRM events: Meta's
 * documented structure wraps event objects inside a top-level
 * `data` array, posted to `/{DATASET_ID}/events`.
 */
export interface CrmRequestBody {
  data: [CrmEventPayload];
}

/** Build the exact outgoing request body (single shared constructor). */
export function buildCrmRequestBody(event: CrmEventPayload): CrmRequestBody {
  return { data: [event] };
}

/**
 * Structural guard for a stored/parsed request body (payload
 * snapshots persisted at confirm time). Accepts the canonical
 * event names only — legacy identifiers are never sent anew.
 */
export function isCrmRequestBody(value: unknown): value is CrmRequestBody {
  return describeCrmRequestBodyIssue(value) === null;
}

/**
 * First failing schema check for a stored/parsed request body, or
 * null when the value is a valid Meta request body. Field names
 * only — never values — so diagnostics stay free of PII.
 */
export function describeCrmRequestBodyIssue(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "body must be an object";
  }
  const data = (value as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== 1) {
    return "data must wrap exactly one event";
  }
  const event = data[0] as Record<string, unknown>;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return "event must be an object";
  }
  if (!isSendableEventName(event.event_name)) {
    return "event_name must be a sendable CRM event";
  }
  if (typeof event.event_time !== "number" || !Number.isFinite(event.event_time)) {
    return "event_time must be a unix timestamp number";
  }
  if (event.action_source !== CRM_ACTION_SOURCE) {
    return 'action_source must be "system_generated"';
  }
  const userData = event.user_data as Record<string, unknown> | null | undefined;
  if (!userData || typeof userData !== "object" || Array.isArray(userData)) {
    return "user_data must be an object";
  }
  if (typeof userData.lead_id !== "string" || !/^\d+$/.test(userData.lead_id)) {
    return "user_data.lead_id must be a digit string";
  }
  const customData = event.custom_data as Record<string, unknown> | null | undefined;
  if (!customData || typeof customData !== "object" || Array.isArray(customData)) {
    return "custom_data must be an object";
  }
  if (customData.lead_event_source !== CRM_LEAD_EVENT_SOURCE) {
    return 'custom_data.lead_event_source must be "Leadfix"';
  }
  if (customData.event_source !== CRM_EVENT_SOURCE) {
    return 'custom_data.event_source must be "crm"';
  }
  return null;
}

/**
 * Recursively sort object keys (deterministic, bytewise) so hashes
 * and wire bytes never depend on insertion order. PostgreSQL
 * JSONB normalizes stored key order (length, then bytewise), which
 * differs from the in-memory builder order — canonicalization
 * keeps confirm-time and drain-time hashes identical across the
 * storage round-trip. Arrays keep their order; scalars pass
 * through untouched.
 */
export function canonicalizeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => canonicalizeJson(v)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Reorder a request body into the builder's emission order
 * (`buildCrmEventPayload`/`buildCrmRequestBody`): event keys
 * [event_name, event_time, action_source, user_data, custom_data],
 * user_data [lead_id, em, ph], custom_data
 * [lead_event_source, event_source]. Used ONLY to recognize
 * pre-fix confirmed hashes, which cover the builder-order bytes
 * (the canonical hash did not exist yet). Unknown extra keys are
 * appended sorted, so genuinely foreign shapes never collide.
 * Must mirror the builders above — pinned by test.
 */
export function orderAsBuilt(body: CrmRequestBody): CrmRequestBody {
  const pick = (o: Record<string, unknown>, keys: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (k in o) out[k] = o[k];
    }
    for (const k of Object.keys(o).sort()) {
      if (!(k in out)) out[k] = o[k];
    }
    return out;
  };
  const rawData = (body as unknown as { data?: unknown }).data;
  const src = (Array.isArray(rawData) ? rawData[0] : {}) as Record<string, unknown>;
  const userData = (src.user_data ?? {}) as Record<string, unknown>;
  const customData = (src.custom_data ?? {}) as Record<string, unknown>;
  return {
    data: [
      {
        event_name: src.event_name,
        event_time: src.event_time,
        action_source: src.action_source,
        user_data: pick(userData, ["lead_id", "em", "ph"]),
        custom_data: pick(customData, ["lead_event_source", "event_source"]),
      },
    ],
  } as unknown as CrmRequestBody;
}

/** Upper bound for Meta Lead ID digits (docs: 15–17 digits; 20 caps abuse without blocking valid ids). */
export const MAX_META_LEAD_ID_LENGTH = 20;

/**
 * Validate a Meta Lead ID: digits only, non-empty, bounded length.
 * Returns the exact digit string. Throws (never coerces, never
 * hashes, never substitutes another id) on anything else.
 */
export function validateMetaLeadId(raw: unknown): string {
  const digits = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(digits) || digits.length > MAX_META_LEAD_ID_LENGTH) {
    throw new MetaCrmError({
      code: "invalid_input",
      message:
        "Refusing to send a CRM event without a valid numeric Meta Lead ID (digits only).",
      status: 400,
    });
  }
  return digits;
}

/**
 * True when the digit string converts to a JS number with zero
 * precision loss. Larger identifiers stay exact strings — never
 * imprecise numbers.
 */
export function isSafeJsonInteger(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  try {
    return BigInt(digits) <= BigInt(Number.MAX_SAFE_INTEGER);
  } catch {
    return false;
  }
}

/**
 * Serialize the outgoing request body. `lead_id` is emitted as a
 * JSON number (Meta's documented integer type) exactly when the
 * digits are exactly representable; otherwise the exact digit
 * string is preserved rather than corrupted by float precision.
 */
export function serializeCrmRequestBody(body: CrmRequestBody): string {
  return JSON.stringify(body, (key, value: unknown) =>
    key === "lead_id" &&
    typeof value === "string" &&
    /^\d+$/.test(value) &&
    isSafeJsonInteger(value)
      ? Number(value)
      : value,
  );
}

/** Parse one validated request body back (tests/diagnostics only). */
export function parseCrmRequestBody(text: string): CrmRequestBody {
  return JSON.parse(text) as CrmRequestBody;
}

/** Clock skew tolerated when rejecting future event times. */
const EVENT_TIME_FUTURE_TOLERANCE_MS = 5 * 60_000;

export function buildCrmEventPayload(args: {
  eventName: CrmEventName;
  eventTimeIso: string;
  metaLeadId: string;
  /**
   * Optional pre-hashed matching identifiers (server-side SHA-256
   * of Meta-normalized values). Raw contact data must never reach
   * this builder — hashing happens in server-only code.
   */
  match?: { em?: string[]; ph?: string[] };
  /**
   * Workspace-configured outbound name for initial Lead events
   * (see `resolveOutboundEventName`). Defaults to the legacy
   * standard "Lead" so existing behavior is byte-identical
   * unless the workspace explicitly opts into "initial_lead".
   */
  initialEventName?: string | null;
}): CrmEventPayload {
  const ms = Date.parse(args.eventTimeIso);
  if (Number.isNaN(ms)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Refusing to send a CRM event with an invalid event time.",
      status: 400,
    });
  }
  // The timestamp must be the actual occurrence (stage-change)
  // time — never the future. Retries reuse the stored occurrence,
  // so a historical payload is never "refreshed".
  if (ms > Date.now() + EVENT_TIME_FUTURE_TOLERANCE_MS) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Refusing to send a CRM event with a future event time.",
      status: 400,
    });
  }
  const leadId = validateMetaLeadId(args.metaLeadId);
  const em = (args.match?.em ?? []).filter((s) => typeof s === "string" && s !== "");
  const ph = (args.match?.ph ?? []).filter((s) => typeof s === "string" && s !== "");
  return {
    event_name: resolveOutboundEventName(args.eventName, args.initialEventName),
    event_time: Math.floor(ms / 1000),
    action_source: CRM_ACTION_SOURCE,
    user_data: {
      lead_id: leadId,
      ...(em.length > 0 ? { em } : {}),
      ...(ph.length > 0 ? { ph } : {}),
    },
    custom_data: { lead_event_source: CRM_LEAD_EVENT_SOURCE, event_source: CRM_EVENT_SOURCE },
  };
}

export interface LeadQualityPreviewFingerprint {
  accountId: string;
  flowId: string;
  runId: string;
  eventName: CrmEventName;
  toQuality: string;
  datasetId: string;
  metaLeadId: string;
  /**
   * Stage-change (occurrence) time: the send must deliver the event
   * with this exact timestamp, so a re-save (new occurrence) or a
   * contact-data change invalidates the preview.
   */
  occurrenceTimeIso: string;
  /** SHA-256 match hashes included in the payload (never raw data). */
  matchEm: readonly string[];
  matchPh: readonly string[];
}

/**
 * Server-generated preview id: a stable fingerprint of everything a
 * manual send depends on. The send endpoint recomputes it from live
 * DB state and rejects mismatches (HTTP 409 + fresh preview), so a
 * preview can never be replayed after the lead, dataset, event
 * mapping, occurrence time, or match data changed underneath it.
 * No Meta-facing `event_id` exists anymore — staleness is checked
 * on the inputs above; the ledger `event_uuid` stays internal and
 * is never part of the fingerprint or the payload.
 */
export function buildLeadQualityPreviewId(
  fingerprint: LeadQualityPreviewFingerprint,
): string {
  // Canonical key order keeps the fingerprint stable for identical
  // inputs. cyrb53 (public-domain, dependency-free) is plenty for
  // a staleness check — it is NOT a security boundary, only a
  // change detector. Pure JS so this module stays importable from
  // client components (the tooltip lives here too).
  const canonical = JSON.stringify({
    accountId: fingerprint.accountId,
    datasetId: fingerprint.datasetId,
    eventName: fingerprint.eventName,
    flowId: fingerprint.flowId,
    matchEm: [...fingerprint.matchEm],
    matchPh: [...fingerprint.matchPh],
    metaLeadId: fingerprint.metaLeadId,
    occurrenceTimeIso: fingerprint.occurrenceTimeIso,
    runId: fingerprint.runId,
    toQuality: fingerprint.toQuality,
  });
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < canonical.length; i++) {
    const ch = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

interface MetaEventsErrorBody {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
}

function safeEventsMessage(body: MetaEventsErrorBody | null, status: number): string {
  const raw = body?.error?.message?.trim();
  if (raw && raw.length > 0) return raw.slice(0, 300);
  return `Meta rejected the CRM event (${status}).`;
}

export interface SendCrmEventArgs {
  datasetId: string;
  accessToken: string;
  payload: CrmEventPayload;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

export interface SendCrmRequestBodyArgs {
  datasetId: string;
  accessToken: string;
  /** Prebuilt exact body — e.g. a confirmed payload snapshot. Sent byte-identically. */
  requestBody: CrmRequestBody;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

export interface SentCrmEvent {
  /** Raw Meta response (stored for monitoring, never includes secrets). */
  response: unknown;
}

/**
 * Send one PREBUILT request body to a dataset's Conversions API
 * edge. Exactly one POST; the body is transmitted byte-identically
 * (`serializeCrmRequestBody`), so a confirmed payload snapshot
 * reaches Meta exactly as previewed. Callers must not retry an
 * uncertain response with a new event — retries resend the
 * identical stored payload.
 */
export async function sendCrmRequestBody(args: SendCrmRequestBodyArgs): Promise<SentCrmEvent> {
  const datasetId = args.datasetId.trim();
  const accessToken = args.accessToken.trim();
  const fetchImpl = args.fetchImpl ?? fetch;

  if (!/^\d{5,32}$/.test(datasetId)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Refusing to send a CRM event without a valid dataset ID.",
      status: 400,
    });
  }
  if (accessToken === "") {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Refusing to send a CRM event without an access token.",
      status: 400,
    });
  }
  if (!isCrmRequestBody(args.requestBody)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Refusing to send a CRM event with an invalid stored payload.",
      status: 400,
    });
  }

  let res: Response;
  try {
    res = await fetchImpl(buildCrmEventsUrl(datasetId), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      // The exact outgoing body: event objects wrapped in the
      // documented top-level `data` array, lead_id numerically
      // serialized only when exactly representable. A confirmed
      // snapshot passes through byte-identically — never rebuilt.
      body: serializeCrmRequestBody(args.requestBody),
    });
  } catch {
    throw new MetaCrmError({
      code: "network_error",
      message: "Could not reach Meta. The event stays queued for retry.",
      status: 502,
    });
  }

  let parsed: unknown = null;
  try {
    const text = await res.text();
    parsed = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    parsed = null;
  }

  const data = (parsed ?? {}) as {
    events_received?: unknown;
    error?: MetaEventsErrorBody["error"];
  };
  const metaError = data.error;

  if (!res.ok || metaError) {
    const metaCode = typeof metaError?.code === "number" ? metaError.code : null;
    const metaSubcode =
      typeof metaError?.error_subcode === "number" ? metaError.error_subcode : null;
    const message = safeEventsMessage(metaError ? { error: metaError } : null, res.status);
    if (metaCode === 200) {
      throw new MetaCrmError({
        code: "forbidden",
        message: `Meta refused the CRM event: insufficient permissions (code 200). ${message}`.slice(0, 300),
        status: 403,
        metaCode,
        metaSubcode,
      });
    }
    if (metaCode === 190 || metaCode === 102 || res.status === 401) {
      throw new MetaCrmError({
        code: "auth_failed",
        message: "Meta rejected the access token. It may be expired or invalid.",
        status: 401,
        metaCode,
        metaSubcode,
      });
    }
    throw new MetaCrmError({
      code: "meta_error",
      message,
      status: res.status >= 500 ? 502 : res.status || 502,
      metaCode,
      metaSubcode,
    });
  }

  return { response: parsed };
}

/**
 * Send one CRM event to a dataset's Conversions API edge. Exactly
 * one POST; callers must not retry an uncertain response with a new
 * event — retries resend the identical stored payload (same
 * occurrence, same transition), and the ledger guarantees a row is
 * only ever delivered while pending.
 */
export async function sendCrmEvent(args: SendCrmEventArgs): Promise<SentCrmEvent> {
  // Single construction path: the prebuilt sender is the only
  // code that touches the wire, so builder output and snapshot
  // sends can never diverge.
  return sendCrmRequestBody({
    datasetId: args.datasetId,
    accessToken: args.accessToken,
    requestBody: buildCrmRequestBody(args.payload),
    fetchImpl: args.fetchImpl,
  });
}
