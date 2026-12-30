// ============================================================
// Reminder lead-details links — per-recipient bearer tokens for
// the dynamic "View Lead Details" URL button on WhatsApp reminder
// templates (migration 216, table `reminder_detail_links`).
//
// Semantics required by the feature:
//   - One link per (reminder, recipient). A multi-recipient
//     reminder mints an independent token per recipient.
//   - Sending or RETRYING a reminder must never invalidate a
//     previously delivered, unexpired link. The plaintext is
//     therefore stored only AES-256-GCM-encrypted (ENCRYPTION_KEY)
//     alongside its SHA-256 lookup hash: a retry decrypts and
//     re-sends the identical token. Rotation happens ONLY when
//     the stored link is expired or revoked.
//   - The plaintext is never logged and never persisted in any
//     message row; it travels solely as the WhatsApp URL-button
//     suffix parameter for that one send.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { encrypt, decrypt } from "@/lib/whatsapp/encryption";
import {
  detailLinkExpiresAt,
  generateDetailLinkToken,
  hashDetailLinkToken,
  isDetailLinkTokenFormat,
  isDetailLinkRowLive,
  loadLeadDetailLink,
  type DetailLinkRow,
} from "@/lib/lead-assignment/detail-link";

export interface ReminderDetailLinkRow {
  id: string;
  account_id: string;
  followup_id: string;
  recipient_phone: string;
  token_hash: string;
  token_encrypted: string;
  expires_at: string;
  revoked_at: string | null;
}

function isLiveRow(row: ReminderDetailLinkRow, now: Date): boolean {
  return isDetailLinkRowLive(
    {
      detail_link_expires_at: row.expires_at,
      detail_link_revoked_at: row.revoked_at,
    },
    now,
  );
}

/**
 * Return the plaintext bearer token to embed in THIS recipient's
 * reminder send. Reuses the stored live link when one exists
 * (decrypting the retained copy so a retry re-delivers the same
 * URL); mints and persists a fresh link only when none exists or
 * the previous one is expired/revoked. Every read/write is scoped
 * by account + reminder + recipient.
 */
export async function ensureReminderDetailLinkToken(
  db: SupabaseClient,
  args: {
    accountId: string;
    followupId: string;
    recipientPhone: string;
    now?: Date;
  },
): Promise<string> {
  const now = args.now ?? new Date();
  const { data, error } = await db
    .from("reminder_detail_links")
    .select("*")
    .eq("account_id", args.accountId)
    .eq("followup_id", args.followupId)
    .eq("recipient_phone", args.recipientPhone)
    .maybeSingle();
  if (error) {
    throw new Error(`Reminder detail link lookup failed: ${error.message}`);
  }
  const existing = (data ?? null) as ReminderDetailLinkRow | null;
  if (existing && isLiveRow(existing, now)) {
    // A live link was already delivered (or attempted) for this
    // recipient: reuse it verbatim so retries never invalidate it.
    return decrypt(existing.token_encrypted);
  }

  const generated = generateDetailLinkToken();
  const expiresAt = detailLinkExpiresAt(now).toISOString();
  const encrypted = encrypt(generated.token);
  if (existing) {
    // Expired or revoked: rotate in place, keeping exactly one
    // row per (reminder, recipient).
    const { error: updateErr } = await db
      .from("reminder_detail_links")
      .update({
        token_hash: generated.hash,
        token_encrypted: encrypted,
        expires_at: expiresAt,
        revoked_at: null,
      })
      .eq("id", existing.id)
      .eq("account_id", args.accountId);
    if (updateErr) {
      throw new Error(`Reminder detail link rotation failed: ${updateErr.message}`);
    }
    return generated.token;
  }
  const { error: insertErr } = await db.from("reminder_detail_links").insert({
    account_id: args.accountId,
    followup_id: args.followupId,
    recipient_phone: args.recipientPhone,
    token_hash: generated.hash,
    token_encrypted: encrypted,
    expires_at: expiresAt,
  });
  if (insertErr) {
    // Unique-violation race (concurrent senders for the same
    // recipient): fall back to the winner's live link when one is
    // now readable, so both sends carry the identical URL.
    const { data: raced } = await db
      .from("reminder_detail_links")
      .select("*")
      .eq("account_id", args.accountId)
      .eq("followup_id", args.followupId)
      .eq("recipient_phone", args.recipientPhone)
      .maybeSingle();
    const racedRow = (raced ?? null) as ReminderDetailLinkRow | null;
    if (racedRow && isLiveRow(racedRow, now)) {
      return decrypt(racedRow.token_encrypted);
    }
    throw new Error(`Reminder detail link creation failed: ${insertErr.message}`);
  }
  return generated.token;
}

/**
 * Resolve a plaintext reminder-link token to its stored row and
 * the linked reminder's Workspace source. Returns null for every
 * failure (bad format, unknown hash, expired, revoked, orphaned)
 * so callers collapse them into one generic invalid message.
 * Tenant scoping: the followup is re-read under the link row's own
 * account_id — a link can never resolve across accounts.
 */
export async function loadReminderDetailLink(
  db: SupabaseClient,
  token: unknown,
  now: Date = new Date(),
): Promise<{
  accountId: string;
  followupId: string;
  recipientPhone: string;
  sourceRunId: string | null;
} | null> {
  if (!isDetailLinkTokenFormat(token)) return null;
  const { data, error } = await db
    .from("reminder_detail_links")
    .select("*")
    .eq("token_hash", hashDetailLinkToken(token))
    .maybeSingle();
  if (error || !data) return null;
  const row = data as ReminderDetailLinkRow;
  if (!isLiveRow(row, now)) return null;

  const { data: followup, error: followupErr } = await db
    .from("whatsapp_followups")
    .select("id, source_kind, source_run_id")
    .eq("id", row.followup_id)
    .eq("account_id", row.account_id)
    .maybeSingle();
  if (followupErr || !followup) return null;
  const f = followup as {
    source_kind?: string | null;
    source_run_id?: string | null;
  };
  return {
    accountId: row.account_id,
    followupId: row.followup_id,
    recipientPhone: row.recipient_phone,
    sourceRunId:
      f.source_kind === "meta_workspace_followup"
        ? (f.source_run_id ?? null)
        : null,
  };
}

/**
 * Unified public-page resolution: assignment tokens (existing
 * behaviour, frozen snapshot) first, then reminder tokens
 * (enhanced live layout). Every failure collapses to `{ok:false}`
 * so the page renders one generic invalid message.
 */
export type AnyDetailLinkResolution =
  | { ok: true; kind: "assignment"; row: DetailLinkRow }
  | {
      ok: true;
      kind: "reminder";
      accountId: string;
      followupId: string;
      recipientPhone: string;
      sourceRunId: string | null;
    }
  | { ok: false };

export async function loadAnyLeadDetailLink(
  db: SupabaseClient,
  token: unknown,
  now: Date = new Date(),
): Promise<AnyDetailLinkResolution> {
  const assignment = await loadLeadDetailLink(db, token, now);
  if (assignment.ok) {
    return { ok: true, kind: "assignment", row: assignment.row };
  }
  const reminder = await loadReminderDetailLink(db, token, now);
  if (reminder) {
    return { ok: true, kind: "reminder", ...reminder };
  }
  return { ok: false };
}
