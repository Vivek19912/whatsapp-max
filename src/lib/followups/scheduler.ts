import type { SupabaseClient } from '@supabase/supabase-js';

import {
  SendMessageError,
  sendReminderViaTemplate,
} from '@/lib/followups/reminder-send';
import {
  mergeRecipientDeliveries,
  normalizeAgentWhatsappNumber,
  parseRecipientDeliveries,
  parseRecipientPhones,
  resolveReminderRecipients,
  type RecipientDelivery,
} from '@/lib/followups/types';
import { persistReminderOutboundMessage } from '@/lib/whatsapp/send-message';

// ============================================================
// Reminder scheduler: claim due rows and deliver each reminder TO
// ITS CREATOR's stored WhatsApp number (`recipient_phone`,
// snapshotted at creation) FROM the account's connected WhatsApp
// Business number. Mirrors the automations-cron claim pattern
// (status flip = lock, affected-row check = ownership).
//
// Template-only policy: EVERY reminder goes through the account's
// (or creator's personal) configured APPROVED template
// (`{{1}}` = reminder text), regardless of the 24-hour
// customer-service window. There is no free-text branch — the
// window is observed for logging only, never for routing. The
// destination is ALWAYS the row's `recipient_phone` snapshot —
// nothing may override it.
//
// A reminder is personal, not a customer message, so this path
// still avoids everything customer-related:
//   - no customer contact / conversation lookup or creation (the
//     Inbox thread below resolves from the RECIPIENT phone only),
//   - no flow-run pausing, no contact phone auto-correct.
// The destination is ALWAYS the row's `recipient_phone` snapshot;
// nothing may override it (not latest messages, assignment, or
// profile state — a later profile-number change does not alter
// already-created reminders).
//
// Inbox visibility: after a successful Meta send, the reminder is
// persisted as a normal outbound `messages` row on the recipient's
// own thread (created via the standard contact/conversation
// helpers), so the Inbox shows it like any business-sent message
// and the status webhook advances it sent → delivered → read on
// the same row. Persistence is best-effort and idempotent on the
// wamid — it never changes the reminder's own sent/failed outcome.
//
// Idempotency: a row is only processed after an atomic
// scheduled→processing flip affecting exactly that row; already-sent
// rows are never re-sent; stale 'processing' rows (crashed worker)
// are reclaimed while attempts < MAX_ATTEMPTS, then failed.
// ============================================================

export const FOLLOWUP_BATCH_LIMIT = 25;
export const FOLLOWUP_MAX_ATTEMPTS = 3;
/** 24-hour customer-service window for free-text sends. */
export const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Crashed-worker reclaim horizon (updated_at older than this). */
export const FOLLOWUP_STALE_MS = 10 * 60 * 1000;

interface FollowupRow {
  id: string;
  account_id: string;
  recipient_phone: string | null;
  /** Multi-recipient snapshot (migration 215); null = legacy single. */
  recipient_phones: string[] | null;
  recipient_deliveries: RecipientDelivery[] | null;
  contact_id: string | null;
  conversation_id: string | null;
  scheduled_for: string;
  message_text: string;
  template_name: string | null;
  template_language: string | null;
  status: string;
  attempts: number;
  created_by: string | null;
  /** Workspace linkage (migration 126); null = standalone reminder. */
  source_kind: string | null;
  source_run_id: string | null;
  /**
   * Explicit per-reminder destination override (migration 140).
   * When true, the scheduler never re-points recipient_phone at the
   * creator's current Settings number. Defaults to false so every
   * historical row keeps the legacy refresh behavior.
   */
  recipient_custom: boolean;
}

function toFollowup(row: Record<string, unknown>): FollowupRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    recipient_phone: (row.recipient_phone as string | null) ?? null,
    recipient_phones: parseRecipientPhones(row.recipient_phones),
    recipient_deliveries: parseRecipientDeliveries(row.recipient_deliveries),
    contact_id: (row.contact_id as string | null) ?? null,
    conversation_id: (row.conversation_id as string | null) ?? null,
    scheduled_for: row.scheduled_for as string,
    message_text: row.message_text as string,
    template_name: (row.template_name as string | null) ?? null,
    template_language: (row.template_language as string | null) ?? null,
    status: row.status as string,
    attempts: (row.attempts as number) ?? 0,
    created_by: (row.created_by as string | null) ?? null,
    source_kind: (row.source_kind as string | null) ?? null,
    source_run_id: (row.source_run_id as string | null) ?? null,
    recipient_custom: (row.recipient_custom as boolean | null) ?? false,
  };
}

export interface DrainResult {
  processed: number;
  sent: number;
  partial: number;
  failed: number;
  skipped: number;
}

async function markFollowup(
  db: SupabaseClient,
  id: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await db.from('whatsapp_followups').update(patch).eq('id', id);
  if (error) {
    console.error('[followups] status update failed:', error.message);
  }
}

function digitsOnly(phone: string | null | undefined): string {
  return (phone ?? '').replace(/\D/g, '');
}

/**
 * Re-point a still-scheduled row whose snapshot went stale: when
 * the creator's CURRENT Reminder WhatsApp Number
 * (`profiles.whatsapp_number`) is valid and differs from the
 * stored snapshot, persist the current number on the row and
 * return it for this send. Returns null when the snapshot stays
 * authoritative (match, no valid current number, or an explicit
 * per-reminder override — `recipient_custom` rows are never
 * re-pointed; the send then proceeds with the snapshot exactly as
 * before). Never throws; never reads the Customer field. Only ever
 * called for rows under an atomic claim — sent/failed/cancelled
 * history is never rewritten.
 */
async function refreshStaleRecipient(
  db: SupabaseClient,
  row: FollowupRow,
  current: FollowupRow,
): Promise<string | null> {
  try {
    if (!row.created_by || !current.recipient_phone) return null;
    if (current.recipient_custom) return null;
    const { data, error } = await db
      .from('profiles')
      .select('whatsapp_number')
      .eq('user_id', row.created_by)
      .maybeSingle();
    if (error || !data) return null;
    const live = normalizeAgentWhatsappNumber(
      (data as { whatsapp_number?: unknown }).whatsapp_number,
    );
    if (!live || live === current.recipient_phone) return null;
    await markFollowup(db, row.id, { recipient_phone: live });
    console.log('[followups] reminder recipient refreshed', {
      reminder_id: row.id,
      from: maskPhoneForLog(current.recipient_phone),
      to: maskPhoneForLog(live),
    });
    return live;
  } catch (err) {
    console.error('[followups] recipient refresh failed:', err);
    return null;
  }
}

/**
 * Is the 24-hour customer-service window open for this recipient?
 * True when the agent's number sent an inbound WhatsApp message to
 * the business within the last 24 hours (matched by trailing
 * digits, so stored/contact formatting differences don't matter).
 * The agent is usually not a contact row, so matching runs by
 * phone, never by contact identity. Any DB failure resolves to
 * closed — the template path always delivers, so failing toward
 * it is the safe direction. Never throws.
 */
export async function isReminderWindowOpen(
  db: SupabaseClient,
  accountId: string,
  recipientPhone: string,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    const suffix = digitsOnly(recipientPhone).slice(-10);
    if (suffix.length < 10) return false;

    const { data: contacts, error: contactsErr } = await db
      .from('contacts')
      .select('id, phone')
      .eq('account_id', accountId);
    if (contactsErr || !contacts) return false;
    const contactIds = (
      (contacts ?? []) as Array<{ id: string; phone?: string | null }>
    )
      .filter((c) => digitsOnly(c.phone).endsWith(suffix))
      .map((c) => c.id);
    if (contactIds.length === 0) return false;

    const { data: conversations, error: convErr } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .in('contact_id', contactIds);
    if (convErr || !conversations) return false;
    const conversationIds = (
      (conversations ?? []) as Array<{ id: string }>
    ).map((c) => c.id);
    if (conversationIds.length === 0) return false;

    const { data: latest, error: msgErr } = await db
      .from('messages')
      .select('created_at')
      .in('conversation_id', conversationIds)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (msgErr || !latest) return false;
    const at = Date.parse(
      (latest as { created_at: string }).created_at,
    );
    if (!Number.isFinite(at)) return false;
    return now.getTime() - at < REMINDER_WINDOW_MS;
  } catch {
    return false;
  }
}

async function processOne(
  db: SupabaseClient,
  row: FollowupRow,
  now: Date = new Date(),
): Promise<'sent' | 'partial' | 'failed' | 'skipped'> {
  // Re-read under the claim: skip anything no longer scheduled
  // (cancelled concurrently) or already finished.
  const { data: fresh, error: freshErr } = await db
    .from('whatsapp_followups')
    .select('*')
    .eq('id', row.id)
    .maybeSingle();
  if (freshErr || !fresh) return 'skipped';
  const current = toFollowup(fresh as Record<string, unknown>);
  if (current.status === 'cancelled' || current.status === 'sent' || current.status === 'partial') {
    return 'skipped';
  }
  // List rows (migration 215) carry their own immutable snapshot;
  // legacy rows resolve through the single recipient_phone exactly
  // as before. Rows with neither fail loudly — the scheduler must
  // never guess (no customer phone, no profile re-read, no
  // conversation inference).
  const storedList = parseRecipientPhones(current.recipient_phones);
  const listMode = storedList !== null;
  if (!listMode && !current.recipient_phone) {
    await markFollowup(db, row.id, {
      status: 'failed',
      failed_at: new Date().toISOString(),
      failure_reason:
        'Reminder has no recipient phone number. Re-create it after adding your WhatsApp number in Settings → Your profile.',
    });
    return 'failed';
  }

  // Audit attribution uses the reminder creator. No conversation is
  // opened: a self-reminder is delivered directly, never threaded
  // into a customer conversation.
  if (!row.created_by) {
    await markFollowup(db, row.id, {
      status: 'failed',
      failed_at: new Date().toISOString(),
      failure_reason: 'Reminder has no creator for audit attribution.',
    });
    return 'failed';
  }

  // Stale-snapshot refresh (LEGACY single rows only — scheduled rows
  // only, history is never rewritten): when the creator changed
  // their Reminder WhatsApp Number after scheduling, the stored
  // snapshot points at the old handset. Re-point this row to the
  // CURRENT configured number before sending and log it. List rows
  // are NEVER refreshed: their creation-time snapshot is
  // authoritative even if Settings changed afterwards.
  if (!listMode) {
    const refreshed = await refreshStaleRecipient(db, row, current);
    if (refreshed !== null) {
      current.recipient_phone = refreshed;
    }
  }
  const recipients = resolveReminderRecipients(current);
  if (recipients.length === 0) {
    await markFollowup(db, row.id, {
      status: 'failed',
      failed_at: new Date().toISOString(),
      failure_reason:
        'Reminder has no recipient phone number. Re-create it after adding your WhatsApp number in Settings → Your profile.',
    });
    return 'failed';
  }
  // Per-recipient progress (list rows only are persisted; legacy
  // single rows keep the exact pre-multi writes below).
  const deliveries = mergeRecipientDeliveries(current.recipient_deliveries, recipients);

  // Routing is template-only (no text branch): every reminder
  // sends through the creator's personal APPROVED template when
  // set (else the account default) with the reminder as {{1}}.
  // The 24-hour window is observed below for logging/diagnostics
  // only — it never changes the send path. Template
  // misconfiguration fails loudly with the reason stored.
  const sendMode = "template" as const;

  // Sequential fan-out: each recipient gets an individual send and
  // an immediately-persisted outcome (list rows), so one failure
  // never blocks the rest and a crashed-worker reclaim skips
  // already-sent recipients instead of duplicating them. (If Meta
  // accepts a send but the process dies before the outcome write,
  // that one recipient can be re-sent on reclaim — the existing
  // at-least-once semantics of this outbox, not exactly-once.)
  for (const phone of recipients) {
    const entry = deliveries.find((d) => d.phone === phone);
    if (!entry || entry.status === 'sent') continue;
    entry.attempts += 1;
    let windowOpen = false;
    try {
      try {
        windowOpen = await isReminderWindowOpen(db, current.account_id, phone, now);
      } catch {
        windowOpen = false;
      }
      const result = await sendReminderViaTemplate(
        db,
        current.account_id,
        {
          to: phone,
          text: current.message_text,
          // Workspace linkage for dynamic lead-details buttons:
          // only rows created from a Workspace lead row carry a
          // source run; standalone reminders pass null and fail
          // closed against such templates (see reminder-send).
          followupId: current.id,
          sourceRunId:
            current.source_kind === 'meta_workspace_followup'
              ? current.source_run_id
              : null,
        },
        // Personal-first template resolution: this reminder sends
        // through ITS CREATOR's fallback template when set — never
        // another agent's configuration.
        current.created_by,
      );
      entry.status = 'sent';
      entry.whatsapp_message_id = result.whatsappMessageId;
      entry.failure_reason = null;
      entry.sent_at = new Date().toISOString();
      if (listMode) {
        const firstSent = deliveries.find((d) => d.status === 'sent');
        await markFollowup(db, row.id, {
          recipient_deliveries: deliveries,
          whatsapp_message_id: firstSent?.whatsapp_message_id ?? null,
        });
      }
      // Inbox persistence (best-effort, never throws): thread the
      // COMPLETE rendered template body onto THIS RECIPIENT's own
      // conversation so the Inbox matches the handset. The wamid
      // dedupes retries; a failure here must not flip the outcome.
      await persistReminderOutboundMessage(db, {
        accountId: current.account_id,
        recipientPhone: phone,
        auditUserId: row.created_by as string,
        contentText: result.renderedText ?? current.message_text,
        whatsappMessageId: result.whatsappMessageId,
        templateName: result.templateName ?? null,
      });
      // Delivery diagnostics only (never tokens, never full numbers).
      console.log('[followups] reminder sent', {
        reminder_id: row.id,
        to: maskPhoneForLog(phone),
        window_open: windowOpen,
        send_mode: sendMode,
        phone_number_id: result.phoneNumberId,
        whatsapp_message_id: result.whatsappMessageId,
        via: result.via ?? 'template',
        ...(result.templateName ? { template_name: result.templateName } : {}),
        ...(result.templateLanguage
          ? { template_language: result.templateLanguage }
          : {}),
        ...(result.recipientWaId ? { recipient_wa_id: result.recipientWaId } : {}),
      });
    } catch (err) {
      const reason =
        err instanceof SendMessageError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Send failed.';
      entry.status = 'failed';
      entry.failure_reason = reason;
      entry.sent_at = null;
      if (listMode) {
        await markFollowup(db, row.id, { recipient_deliveries: deliveries });
      }
      console.error('[followups] reminder send failed', {
        reminder_id: row.id,
        to: maskPhoneForLog(phone),
        window_open: windowOpen,
        send_mode: sendMode,
        error_code: err instanceof SendMessageError ? err.code : 'unknown',
        reason,
      });
    }
  }

  const sentEntries = deliveries.filter((d) => d.status === 'sent');
  const failedEntries = deliveries.filter((d) => d.status === 'failed');
  const nowIso = new Date().toISOString();
  if (!listMode) {
    // Legacy single-recipient writes, exactly as before.
    const only = deliveries[0];
    if (only?.status === 'sent') {
      await markFollowup(db, row.id, {
        status: 'sent',
        sent_at: nowIso,
        whatsapp_message_id: only.whatsapp_message_id,
        failure_reason: null,
      });
      return 'sent';
    }
    await markFollowup(db, row.id, {
      status: 'failed',
      failed_at: nowIso,
      failure_reason: only?.failure_reason ?? 'Send failed.',
    });
    return 'failed';
  }
  const firstSent = sentEntries[0] ?? null;
  const latestSentAt =
    sentEntries.map((d) => d.sent_at).filter((v): v is string => typeof v === 'string').sort().pop() ??
    null;
  if (failedEntries.length === 0) {
    await markFollowup(db, row.id, {
      status: 'sent',
      sent_at: latestSentAt ?? nowIso,
      failed_at: null,
      whatsapp_message_id: firstSent?.whatsapp_message_id ?? null,
      failure_reason: null,
      recipient_deliveries: deliveries,
    });
    return 'sent';
  }
  if (sentEntries.length === 0) {
    await markFollowup(db, row.id, {
      status: 'failed',
      sent_at: null,
      failed_at: nowIso,
      whatsapp_message_id: null,
      failure_reason: failedEntries[0]?.failure_reason ?? 'Send failed.',
      recipient_deliveries: deliveries,
    });
    return 'failed';
  }
  await markFollowup(db, row.id, {
    status: 'partial',
    sent_at: latestSentAt ?? nowIso,
    failed_at: nowIso,
    whatsapp_message_id: firstSent?.whatsapp_message_id ?? null,
    failure_reason: failedEntries[0]?.failure_reason ?? 'Send failed.',
    recipient_deliveries: deliveries,
  });
  return 'partial';
}

/**
 * Mask a phone number for logs: first two + last two digits only
 * (`9174******19`). Secrets and full numbers must never hit logs.
 */
function maskPhoneForLog(phone: string | null): string {
  if (!phone) return '(none)';
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `${digits.slice(0, 2)}******${digits.slice(-2)}`;
}

/**
 * Drain due follow-ups. Safe under overlapping workers: each row is
 * claimed atomically and re-checked after the claim. Never throws —
 * per-row failures are counted, and unexpected errors resolve to
 * zeroed counts so cron responses stay stable.
 */
export async function drainDueFollowups(
  db: SupabaseClient,
  now: Date = new Date(),
): Promise<DrainResult> {
  const outcome: DrainResult = { processed: 0, sent: 0, partial: 0, failed: 0, skipped: 0 };
  try {
    const staleCutoff = new Date(now.getTime() - FOLLOWUP_STALE_MS).toISOString();
    const { data: due, error } = await db
      .from('whatsapp_followups')
      .select('*')
      .or(
        `and(status.eq.scheduled,scheduled_for.lte.${now.toISOString()}),and(status.eq.processing,updated_at.lt.${staleCutoff})`,
      )
      .order('scheduled_for', { ascending: true })
      .limit(FOLLOWUP_BATCH_LIMIT);
    if (error) {
      console.error('[followups] due query failed:', error.message);
      return outcome;
    }
    for (const raw of (due ?? []) as Record<string, unknown>[]) {
      const row = toFollowup(raw);
      if (row.attempts >= FOLLOWUP_MAX_ATTEMPTS) {
        await markFollowup(db, row.id, {
          status: 'failed',
          failed_at: new Date().toISOString(),
          failure_reason: 'Gave up after repeated attempts.',
        });
        outcome.processed += 1;
        outcome.failed += 1;
        continue;
      }
      // Atomic claim: exactly one worker flips the row. The
      // predicate repeats the due filter so a row claimed moments
      // ago by a live worker (fresh 'processing') can never be
      // re-claimed — only scheduled rows and provably stale
      // processing rows flip.
      const { data: claimed, error: claimErr } = await db
        .from('whatsapp_followups')
        .update({
          status: 'processing',
          attempts: row.attempts + 1,
        })
        .eq('id', row.id)
        .or(
          `and(status.eq.scheduled),and(status.eq.processing,updated_at.lt.${staleCutoff})`,
        )
        .select()
        .maybeSingle();
      if (claimErr || !claimed) continue;
      outcome.processed += 1;
      try {
        const result = await processOne(db, toFollowup(claimed as Record<string, unknown>), now);
        outcome[result] += 1;
      } catch (err) {
        console.error('[followups] row processing failed:', err);
        await markFollowup(db, row.id, {
          status: 'failed',
          failed_at: new Date().toISOString(),
          failure_reason: 'Unexpected processing error.',
        });
        outcome.failed += 1;
      }
    }
    return outcome;
  } catch (err) {
    console.error('[followups] drain failed:', err);
    return outcome;
  }
}
