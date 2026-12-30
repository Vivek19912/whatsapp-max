// ============================================================
// Lead-details link tokens — server-side only (node:crypto).
//
// Mirrors the invitation-token pattern in
// src/lib/auth/invitations.ts: 32 CSPRNG bytes, base64url
// (43 chars), SHA-256 hex digest persisted — plaintext is
// returned exactly once (into the WhatsApp URL button parameter
// for that send) and NEVER stored or logged.
//
// Lifecycle: generated at the first applicable send attempt,
// hash + expiry persisted BEFORE the Meta call. Plaintext is
// never retained for retries — a retry generates a fresh token
// and replaces the hash, which is safe because an undelivered
// token is unknown to anyone. (If Meta accepted a send but the
// client timed out, the retry delivers a second message with a
// new link and the first link dies with its overwritten hash —
// the same at-least-once semantics the outbox already has.)
// ============================================================

import { createHash, randomBytes } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { LeadDetailEntry } from "@/lib/meta-lead-ads/lead-details";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";

/** Lead-details link lifetime. */
export const DETAIL_LINK_EXPIRY_DAYS = 30;

export interface GeneratedDetailLinkToken {
  /** Plaintext bearer token — send once via the URL button, never persist/log. */
  token: string;
  /** SHA-256 hex digest — the only form ever stored. */
  hash: string;
}

/** Fresh opaque token + its storage hash. */
export function generateDetailLinkToken(): GeneratedDetailLinkToken {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashDetailLinkToken(token) };
}

/** Deterministic SHA-256 of a plaintext token (lookup key). */
export function hashDetailLinkToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Expiry instant for a token generated at `now` (injectable for tests). */
export function detailLinkExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + DETAIL_LINK_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Cheap shape gate before hashing/DB lookup on the public page:
 * tokens we mint are always 43-char base64url. Anything else
 * (path junk, probes) is rejected without touching the DB.
 */
export function isDetailLinkTokenFormat(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

/** Outbox-row fields the public page is allowed to read. */
export interface DetailLinkRow {
  account_id: string;
  form_id: string | null;
  lead_name: string | null;
  lead_phone: string | null;
  lead_details_structured: unknown;
  detail_link_expires_at: string | null;
  detail_link_revoked_at: string | null;
  created_at: string | null;
  /** Workspace linkage (assignment rows only; absent on older selects). */
  flow_id?: string | null;
  flow_run_id?: string | null;
}

/**
 * Validate a stored structured snapshot before rendering: must
 * be an array of {question, answer} string pairs. Malformed
 * entries are dropped, never guessed. Internal Meta keys never
 * reach storage through the builder, but a legacy/hand-edited
 * row could contain one — filtered again here by exact key so
 * the page can never surface them.
 */
const INTERNAL_SNAPSHOT_KEYS: ReadonlySet<string> = new Set([
  "meta_lead_source",
  "phone_number_verified",
]);

export function parseLeadDetailEntries(value: unknown): LeadDetailEntry[] {
  if (!Array.isArray(value)) return [];
  const out: LeadDetailEntry[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    const answer = typeof rec.answer === "string" ? rec.answer.trim() : "";
    if (question === "" || answer === "") continue;
    const key = question.toLowerCase().replace(/[-_]+/g, "_");
    if (INTERNAL_SNAPSHOT_KEYS.has(key)) continue;
    out.push({ question, answer });
  }
  return out;
}

/** True iff the row's link is currently redeemable. Pure. */
export function isDetailLinkRowLive(
  row: Pick<DetailLinkRow, "detail_link_expires_at" | "detail_link_revoked_at"> | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!row) return false;
  if (row.detail_link_revoked_at) return false;
  if (!row.detail_link_expires_at) return false;
  const expires = new Date(row.detail_link_expires_at).getTime();
  return Number.isFinite(expires) && expires > now.getTime();
}

/**
 * Authorization for the INTERNAL (authenticated) lead-details
 * page and the Inbox link resolver. The caller must already be
 * account-scoped (row.account_id === caller's account — enforced
 * by both callers' queries); this decides WHO inside the account
 * may open the snapshot:
 *   - owner/admin (hasMinRole 'admin'), or
 *   - the notification's assignee (assignees.user_id === caller), or
 *   - the current Workspace run owner (Assigned To cell).
 * Fail-closed: any lookup error counts as not authorized.
 * Bearer expiry/revocation intentionally do NOT apply here —
 * session authorization supersedes the public-link window.
 */
export async function canAccessLeadDetailNotification(
  db: SupabaseClient,
  row: {
    account_id: string;
    assignee_id: string | null;
    flow_id: string | null;
    flow_run_id: string | null;
  },
  caller: { userId: string; role: AccountRole },
): Promise<boolean> {
  if (hasMinRole(caller.role, "admin")) return true;
  try {
    if (row.assignee_id) {
      const { data } = await db
        .from("lead_assignment_table_assignees")
        .select("user_id")
        .eq("id", row.assignee_id)
        .maybeSingle();
      const assigneeUserId = (data as { user_id?: string | null } | null)?.user_id;
      if (assigneeUserId && assigneeUserId === caller.userId) return true;
    }
  } catch {
    // Fail closed below unless run ownership grants access.
  }
  try {
    if (row.flow_id && row.flow_run_id) {
      return await isRunOwnedByUser(db, {
        accountId: row.account_id,
        flowId: row.flow_id,
        runId: row.flow_run_id,
        userId: caller.userId,
      });
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Resolve a plaintext token to its outbox row (server-side, read
 * only). Every failure — bad format, unknown hash, expired,
 * revoked — collapses to `{ ok: false }` so callers cannot help
 * probing distinguish them. The query is by token HASH only;
 * account scoping comes from the row itself.
 */
export async function loadLeadDetailLink(
  db: SupabaseClient,
  token: unknown,
  now: Date = new Date(),
): Promise<{ ok: true; row: DetailLinkRow } | { ok: false }> {
  if (!isDetailLinkTokenFormat(token)) return { ok: false };
  const { data, error } = await db
    .from("lead_assignment_notifications")
    .select(
      "account_id, form_id, lead_name, lead_phone, lead_details_structured, detail_link_expires_at, detail_link_revoked_at, created_at, flow_id, flow_run_id",
    )
    .eq("detail_token_hash", hashDetailLinkToken(token))
    .maybeSingle();
  if (error || !data) return { ok: false };
  const row = data as DetailLinkRow;
  if (!isDetailLinkRowLive(row, now)) return { ok: false };
  return { ok: true, row };
}
