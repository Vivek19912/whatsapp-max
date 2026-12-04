// ============================================================
// Meta CRM delivery preview — prepare → preview → confirm → submit.
//
// Single canonical integrity layer for EVERY user-initiated Meta
// CRM event delivery (first-time send, cross-dataset delivery,
// replay, manual/status-change send, retry/resend).
//
// Flow:
//   1. Backend prepares the COMPLETE final request body with the
//      SAME builder the drain uses (`buildCrmEventPayload` +
//      `buildCrmRequestBody` from `./lead-quality`) and returns it
//      to the authorized frontend for inspection.
//   2. The UI displays that exact body (pretty-printed wire JSON —
//      see `formatWireJson`) plus a signed preview token.
//   3. The user confirms. The confirm endpoint verifies the token
//      signature + expiry, REBUILDS the payload from live DB state,
//      and deep-compares it (SHA-256 over the exact wire bytes)
//      with what was previewed. Any drift (status, dataset, lead,
//      contact hashes, occurrence time) → 409 + fresh preview,
//      never a silent different send.
//   4. The confirmed payload snapshot (body + hash) is persisted
//      on the ledger/replay row (migration 190). The async
//      outbox drain submits THAT snapshot byte-identically — a
//      later contact edit can never alter an already-confirmed
//      delivery.
//
// Integrity mechanism: HMAC-SHA256 signed tokens (server secret
// only — `META_CRM_PREVIEW_SECRET`, falling back to the existing
// `ENCRYPTION_KEY`) + SHA-256 payload hashes. Tokens expire after
// `PREVIEW_TOKEN_TTL_MS` and are single-delivery scoped
// (account + dataset + lead + event + kind bound).
//
// Privacy: tokens and snapshots carry NO raw contact data (only
// SHA-256 match hashes), NO Meta access tokens, NO credentials.
// ============================================================

import { createHmac, createHash, timingSafeEqual } from "node:crypto";

import { MetaCrmError } from "./datasets";
import {
  buildCrmEventPayload,
  buildCrmRequestBody,
  canonicalizeJson,
  orderAsBuilt,
  serializeCrmRequestBody,
  type CrmEventName,
  type CrmRequestBody,
} from "./lead-quality";

/** Preview token validity: long enough to inspect, short enough to stay fresh. */
export const PREVIEW_TOKEN_TTL_MS = 15 * 60_000;

/** Token envelope version (bump only for breaking claim changes). */
const PREVIEW_TOKEN_VERSION = 1;

/**
 * Delivery kinds — each confirm endpoint accepts exactly its own
 * kind(s), so a preview prepared for one delivery can never be
 * redeemed on another.
 */
export type DeliveryPreviewKind =
  | "transition"
  | "ledger-first"
  | "replay"
  | "retry-ledger"
  | "retry-replay";

/** Human delivery labels shown in the confirmation dialog. */
export type DeliveryTypeLabel =
  | "First delivery"
  | "Status change"
  | "Cross-dataset delivery"
  | "Replay"
  | "Retry";

export function deliveryTypeForKind(kind: DeliveryPreviewKind): DeliveryTypeLabel {
  switch (kind) {
    case "transition":
      return "Status change";
    case "ledger-first":
      return "First delivery";
    case "replay":
      return "Replay";
    case "retry-ledger":
    case "retry-replay":
      return "Retry";
  }
}

export interface PreviewTokenClaims {
  v: number;
  kind: DeliveryPreviewKind;
  accountId: string;
  datasetId: string;
  eventName: CrmEventName;
  /** Pinned occurrence (stage-change) instant — never the send-click moment. */
  eventTimeIso: string;
  metaLeadId: string;
  /** SHA-256 match hashes included in the previewed payload (never raw data). */
  matchEm: string[];
  matchPh: string[];
  /** SHA-256 over the exact wire bytes (`serializeCrmRequestBody`). */
  payloadHash: string;
  /** Original ledger event for replay / retry kinds; null otherwise. */
  originalEventId: string | null;
  /** Ledger/replay row for retry kinds; null otherwise. */
  rowId: string | null;
  /** Stored display values for transition kinds (staleness check). */
  fromQuality: string | null;
  toQuality: string | null;
  flowId: string | null;
  runId: string | null;
  iat: number;
  exp: number;
}

export interface PreparedDeliveryPreview {
  /** The COMPLETE outgoing body from the shared constructor. */
  requestBody: CrmRequestBody;
  /** SHA-256 over the exact wire bytes. */
  payloadHash: string;
  /** Signed token binding every input above; redeem on confirm. */
  previewToken: string;
  /** Unix seconds for the pinned occurrence (from the payload). */
  eventTime: number;
  /** Absolute token expiry (ms epoch) for UI countdowns. */
  expiresAt: number;
}

/**
 * Issue a signed preview token for an ALREADY-BUILT body (e.g. a
 * stored confirmed snapshot being resent on retry). The hash is
 * over the exact bytes that will be transmitted. Prefer
 * `prepareDeliveryPreview` for fresh builds.
 */
export function issuePreviewTokenForBody(args: {
  kind: DeliveryPreviewKind;
  accountId: string;
  datasetId: string;
  eventName: CrmEventName;
  eventTimeIso: string;
  metaLeadId: string;
  matchEm: string[];
  matchPh: string[];
  payloadHash: string;
  eventTime: number;
  originalEventId?: string | null;
  rowId?: string | null;
  fromQuality?: string | null;
  toQuality?: string | null;
  flowId?: string | null;
  runId?: string | null;
  nowMs?: number;
}): { previewToken: string; expiresAt: number } {
  const nowMs = args.nowMs ?? Date.now();
  const claims: PreviewTokenClaims = {
    v: PREVIEW_TOKEN_VERSION,
    kind: args.kind,
    accountId: args.accountId,
    datasetId: args.datasetId,
    eventName: args.eventName,
    eventTimeIso: args.eventTimeIso,
    metaLeadId: args.metaLeadId,
    matchEm: [...args.matchEm],
    matchPh: [...args.matchPh],
    payloadHash: args.payloadHash,
    originalEventId: args.originalEventId ?? null,
    rowId: args.rowId ?? null,
    fromQuality: args.fromQuality ?? null,
    toQuality: args.toQuality ?? null,
    flowId: args.flowId ?? null,
    runId: args.runId ?? null,
    iat: nowMs,
    exp: nowMs + PREVIEW_TOKEN_TTL_MS,
  };
  const encoded = base64UrlEncode(JSON.stringify(claims));
  const signature = createHmac("sha256", previewSecret()).update(encoded).digest("base64url");
  return { previewToken: `${encoded}.${signature}`, expiresAt: claims.exp };
}

function previewSecret(): string {
  const secret =
    (typeof process.env.META_CRM_PREVIEW_SECRET === "string" &&
    process.env.META_CRM_PREVIEW_SECRET.trim() !== ""
      ? process.env.META_CRM_PREVIEW_SECRET.trim()
      : process.env.ENCRYPTION_KEY ?? ""
    ).trim();
  if (!secret) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "Delivery preview is not configured (missing preview secret).",
      status: 503,
    });
  }
  return secret;
}

function base64UrlEncode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function base64UrlDecode(segment: string): string {
  return Buffer.from(segment, "base64url").toString("utf8");
}

/** SHA-256 hex over the exact wire bytes Meta receives. */
function wireBytes(body: CrmRequestBody): string {
  return serializeCrmRequestBody(body);
}

/**
 * Canonical wire bytes: keys sorted recursively, so the hash is
 * identical however the object was ordered in memory or by
 * PostgreSQL JSONB (which normalizes key order on storage,
 * differently from the builder's insertion order). Arrays keep
 * their order; values are untouched.
 */
export function canonicalWireJson(body: CrmRequestBody): string {
  return wireBytes(canonicalizeJson(body) as CrmRequestBody);
}

/**
 * SHA-256 over the CANONICAL wire bytes — the single integrity
 * hash for confirm-time and drain-time. Order-insensitive, so a
 * storage round-trip can never invalidate a confirmed payload.
 */
export function hashRequestBody(body: CrmRequestBody): string {
  return createHash("sha256").update(canonicalWireJson(body), "utf8").digest("hex");
}

/**
 * Pre-fix order-sensitive hash — recognizes snapshots confirmed
 * before canonical hashing by re-emitting the builder-order bytes
 * (see `orderAsBuilt`) and hashing those. Used ONLY as a
 * read-only fallback when validating those legacy rows; never
 * issued for new previews.
 */
export function hashRequestBodyAsStored(body: CrmRequestBody): string {
  return createHash("sha256").update(wireBytes(orderAsBuilt(body) as CrmRequestBody), "utf8").digest("hex");
}

/**
 * Build the previewed payload with the SAME constructors the
 * drain uses, hash the wire bytes, and issue a signed token
 * binding every input. Pure (no DB, no Meta) — callers resolve
 * inputs from live DB state first.
 */
export function prepareDeliveryPreview(args: {
  kind: DeliveryPreviewKind;
  accountId: string;
  datasetId: string;
  eventName: CrmEventName;
  eventTimeIso: string;
  metaLeadId: string;
  match?: { em?: string[]; ph?: string[] };
  originalEventId?: string | null;
  rowId?: string | null;
  fromQuality?: string | null;
  toQuality?: string | null;
  flowId?: string | null;
  runId?: string | null;
  nowMs?: number;
  /**
   * Workspace-configured outbound name for initial Lead events
   * (see `resolveOutboundEventName`). The token binds the
   * canonical event name; the payload — and therefore the hash —
   * carries the resolved outbound name.
   */
  initialEventName?: string | null;
}): PreparedDeliveryPreview {
  const nowMs = args.nowMs ?? Date.now();
  const matchEm = [...(args.match?.em ?? [])].filter((s) => typeof s === "string" && s !== "");
  const matchPh = [...(args.match?.ph ?? [])].filter((s) => typeof s === "string" && s !== "");
  const payload = buildCrmEventPayload({
    eventName: args.eventName,
    eventTimeIso: args.eventTimeIso,
    metaLeadId: args.metaLeadId,
    match: { em: matchEm, ph: matchPh },
    initialEventName: args.initialEventName,
  });
  const requestBody = buildCrmRequestBody(payload);
  const payloadHash = hashRequestBody(requestBody);
  const { previewToken, expiresAt } = issuePreviewTokenForBody({
    kind: args.kind,
    accountId: args.accountId,
    datasetId: args.datasetId,
    eventName: args.eventName,
    eventTimeIso: args.eventTimeIso,
    metaLeadId: args.metaLeadId,
    matchEm,
    matchPh,
    payloadHash,
    eventTime: payload.event_time,
    originalEventId: args.originalEventId ?? null,
    rowId: args.rowId ?? null,
    fromQuality: args.fromQuality ?? null,
    toQuality: args.toQuality ?? null,
    flowId: args.flowId ?? null,
    runId: args.runId ?? null,
    nowMs,
  });
  return {
    requestBody,
    payloadHash,
    previewToken,
    eventTime: payload.event_time,
    expiresAt,
  };
}

function isPreviewKind(value: unknown): value is DeliveryPreviewKind {
  return (
    value === "transition" ||
    value === "ledger-first" ||
    value === "replay" ||
    value === "retry-ledger" ||
    value === "retry-replay"
  );
}

/**
 * Verify a preview token's signature, version, account binding
 * and expiry. Returns the bound claims. Does NOT compare payload
 * state — callers rebuild from live DB and call
 * `assertPreviewFresh` for the drift check.
 */
export function verifyDeliveryPreviewToken(
  token: unknown,
  args: { accountId: string; expectedKinds: readonly DeliveryPreviewKind[]; nowMs?: number },
): PreviewTokenClaims {
  if (typeof token !== "string" || token.trim() === "") {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "A preview token is required. Fetch the payload preview first.",
      status: 400,
    });
  }
  const raw = token.trim();
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token is invalid. Fetch a fresh payload preview.",
      status: 400,
    });
  }
  const encoded = raw.slice(0, dot);
  const provided = raw.slice(dot + 1);
  let expected: string;
  try {
    expected = createHmac("sha256", previewSecret()).update(encoded).digest("base64url");
  } catch (err) {
    throw err instanceof MetaCrmError
      ? err
      : new MetaCrmError({
          code: "invalid_input",
          message: "Delivery preview is not configured (missing preview secret).",
          status: 503,
        });
  }
  let signatureOk = false;
  try {
    const a = Buffer.from(provided, "base64url");
    const b = Buffer.from(expected, "base64url");
    signatureOk = a.length === b.length && timingSafeEqual(a, b);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token is invalid or was tampered with. Fetch a fresh payload preview.",
      status: 400,
    });
  }
  let claims: PreviewTokenClaims;
  try {
    claims = JSON.parse(base64UrlDecode(encoded)) as PreviewTokenClaims;
  } catch {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token is invalid. Fetch a fresh payload preview.",
      status: 400,
    });
  }
  if (
    !claims ||
    claims.v !== PREVIEW_TOKEN_VERSION ||
    !isPreviewKind(claims.kind) ||
    typeof claims.accountId !== "string" ||
    typeof claims.datasetId !== "string" ||
    typeof claims.payloadHash !== "string"
  ) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token is invalid. Fetch a fresh payload preview.",
      status: 400,
    });
  }
  if (claims.accountId !== args.accountId) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token belongs to a different workspace.",
      status: 400,
    });
  }
  if (!args.expectedKinds.includes(claims.kind)) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This preview token is not valid for this delivery.",
      status: 400,
    });
  }
  const nowMs = args.nowMs ?? Date.now();
  if (typeof claims.exp !== "number" || nowMs > claims.exp) {
    throw new MetaCrmError({
      code: "invalid_input",
      message: "This payload preview expired. Fetch a fresh preview and confirm again.",
      status: 410,
    });
  }
  return claims;
}

/**
 * Fail closed when anything the preview depends on changed after
 * it was generated: rebuild the payload from CURRENT live inputs
 * and require byte-identical wire bytes. Returns the rebuilt body
 * (== the previewed body) for the caller to persist as the
 * immutable snapshot.
 */
export function assertPreviewFresh(args: {
  claims: PreviewTokenClaims;
  eventName: CrmEventName;
  eventTimeIso: string;
  metaLeadId: string;
  datasetId: string;
  match?: { em?: string[]; ph?: string[] };
  /**
   * Workspace-configured outbound name for initial Lead events.
   * Must match what the preview was built with: a config change
   * in between rebuilds different bytes, fails the hash check,
   * and forces a fresh preview — never a silent different send.
   */
  initialEventName?: string | null;
}): CrmRequestBody {
  const rebuilt = buildCrmRequestBody(
    buildCrmEventPayload({
      eventName: args.eventName,
      eventTimeIso: args.eventTimeIso,
      metaLeadId: args.metaLeadId,
      match: args.match,
      initialEventName: args.initialEventName,
    }),
  );
  const rebuiltHash = hashRequestBody(rebuilt);
  const drifted =
    rebuiltHash !== args.claims.payloadHash ||
    args.eventName !== args.claims.eventName ||
    args.eventTimeIso !== args.claims.eventTimeIso ||
    args.metaLeadId !== args.claims.metaLeadId ||
    args.datasetId !== args.claims.datasetId ||
    JSON.stringify([...(args.match?.em ?? [])]) !== JSON.stringify(args.claims.matchEm) ||
    JSON.stringify([...(args.match?.ph ?? [])]) !== JSON.stringify(args.claims.matchPh);
  if (drifted) {
    throw new MetaCrmError({
      code: "stale_preview",
      message: "The preview changed (status, dataset, lead, or matching data). Review the fresh preview and send again.",
      status: 409,
    });
  }
  return rebuilt;
}

/**
 * Pretty-print the EXACT wire JSON Meta receives: re-indent the
 * serialized wire bytes (never re-stringify the in-memory object,
 * so the numeric-when-safe `lead_id` encoding is preserved
 * exactly as transmitted).
 */
export function formatWireJson(body: CrmRequestBody): string {
  try {
    return JSON.stringify(JSON.parse(serializeCrmRequestBody(body)) as unknown, null, 2);
  } catch {
    return serializeCrmRequestBody(body);
  }
}

/** Safe endpoint display (no credentials — the dataset path only). */
export function previewEndpointFor(datasetId: string): string {
  const trimmed = datasetId.trim();
  return `POST https://graph.facebook.com/v27.0/${trimmed}/events`;
}
