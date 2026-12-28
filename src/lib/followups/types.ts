// ============================================================
// WhatsApp Reminder model + validation (server and client share
// these so the dialog and the API reject identically).
//
// User-facing name is "Reminders". Internal identifiers
// (`whatsapp_followups`, `/api/followups`) are unchanged.
//
// Product model: a reminder is delivered TO ITS CREATOR's stored
// WhatsApp number (`recipient_phone`, snapshotted at creation).
// The customer (`contact_id`) is optional context only and NEVER
// determines the destination.
//
// Timezone: scheduled_for is an absolute UTC instant. The dialog
// collects local date + time in the AGENT'S browser timezone (the
// same convention as dashboard analytics' tz handling) and sends
// ISO; display re-localizes in the browser. Never hardcode a zone.
// ============================================================

import {
  isValidE164,
  sanitizePhoneForMeta,
} from "@/lib/whatsapp/phone-utils";

export const FOLLOWUP_STATUSES = [
  'scheduled',
  'processing',
  'sent',
  'partial',
  'failed',
  'cancelled',
] as const;

export type FollowupStatus = (typeof FOLLOWUP_STATUSES)[number];

export function isFollowupStatus(value: unknown): value is FollowupStatus {
  return (
    typeof value === 'string' &&
    (FOLLOWUP_STATUSES as readonly string[]).includes(value)
  );
}

/** Per-recipient delivery outcome stored in `recipient_deliveries` JSONB. */
export interface RecipientDelivery {
  /** Canonical digits-only E.164 recipient. */
  phone: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  whatsapp_message_id: string | null;
  failure_reason: string | null;
  sent_at: string | null;
}

export interface Followup {
  id: string;
  account_id: string;
  /**
   * Immutable recipient snapshot: the creating agent's own WhatsApp
   * number (digits-only E.164) captured at creation. The scheduler
   * sends ONLY here. NULL only on legacy pre-snapshot rows, which
   * the scheduler fails loudly instead of guessing. For multi-
   * recipient rows this mirrors the FIRST entry of recipient_phones.
   */
  recipient_phone: string | null;
  /**
   * Multi-recipient snapshot (migration 215). NULL = legacy single
   * recipient via recipient_phone. Non-null lists are authoritative
   * and immune to later Settings changes.
   */
  recipient_phones?: string[] | null;
  /** Per-recipient outcomes for list rows; null on legacy rows. */
  recipient_deliveries?: RecipientDelivery[] | null;
  /** Optional customer context only — NEVER the recipient. */
  contact_id: string | null;
  conversation_id: string | null;
  scheduled_for: string;
  message_text: string;
  template_name: string | null;
  template_language: string | null;
  status: FollowupStatus;
  attempts: number;
  whatsapp_message_id: string | null;
  message_id: string | null;
  sent_at: string | null;
  /**
   * Delivery receipts reconciled from Meta status webhooks keyed by
   * `whatsapp_message_id` (migration 098). NULL = unknown (either
   * no callback arrived yet, or the row predates reconciliation).
   * A NULL receipt never implies failure — only `failed` does.
   */
  delivered_at: string | null;
  read_at: string | null;
  cancelled_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** List-view enrichment only (never persisted on the row). */
  contact_name?: string | null;
  contact_phone?: string | null;
  /** Creator profile resolved server-side (null when unavailable). */
  creator?: FollowupCreator | null;
  /** Optional origin columns (absent on pre-migration schemas). */
  source_kind?: string | null;
  source_run_id?: string | null;
  recipient_custom?: boolean | null;
  /** Resolved Workspace context (null when not resolvable). */
  workspace?: FollowupWorkspaceContext | null;
}

/**
 * Display delivery state. `sent` means Meta accepted the request
 * only — Delivered requires `delivered_at`, Read requires
 * `read_at`. NULL receipts imply nothing (no callback yet).
 */
export type FollowupDisplayStatus =
  | "scheduled"
  | "processing"
  | "sent"
  | "partial"
  | "delivered"
  | "read"
  | "failed"
  | "cancelled";

export function displayFollowupStatus(
  row: Pick<Followup, "status" | "delivered_at" | "read_at">,
): FollowupDisplayStatus {
  if (row.status === "sent") {
    if (row.read_at) return "read";
    if (row.delivered_at) return "delivered";
    return "sent";
  }
  return row.status;
}

/** Creator profile as exposed on reminder rows (email admin+ only). */
export interface FollowupCreator {
  id: string;
  full_name: string | null;
  email: string | null;
  account_role: string | null;
}

/** Workspace origin resolved from source_run_id (all nullable). */
export interface FollowupWorkspaceContext {
  flow_name: string | null;
  lead_name: string | null;
  lead_phone: string | null;
  assignee_name: string | null;
}

/** Meta text-message body cap — mirrors WhatsApp's 4096 limit. */
export const FOLLOWUP_MESSAGE_MAX = 4096;

export interface FollowupInput {
  contact_id: unknown;
  scheduled_for: unknown;
  message_text: unknown;
  template_name?: unknown;
  template_language?: unknown;
  /** Optional explicit recipient list (multi-recipient reminders). */
  recipient_phones?: unknown;
}

export interface ValidFollowupInput {
  contact_id: string | null;
  scheduled_for: string;
  message_text: string;
  template_name: string | null;
  template_language: string | null;
}

/**
 * Normalize a candidate agent WhatsApp number into the canonical
 * digits-only E.164 form Meta expects (`sanitizePhoneForMeta`),
 * or return null when it is missing/invalid. Shared by the
 * profile form (client), the reminder dialog (client), and
 * POST /api/followups (server) so all three agree.
 *
 * Never falls back to anything: no email, no business number, no
 * customer phone. Null means "fail closed".
 */
export function normalizeRecipientPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sanitized = sanitizePhoneForMeta(value);
  if (!sanitized || !isValidE164(sanitized)) return null;
  return sanitized;
}

/**
 * Default country code applied when the entered number carries no
 * country code (a bare 10-digit national number). Product market
 * is India; never guessed for longer inputs.
 */
export const AGENT_NUMBER_DEFAULT_COUNTRY_CODE = "91";

/**
 * Strict agent-number normalization for Reminder delivery.
 *
 * Same canonical digits-only form as normalizeRecipientPhone,
 * with one product rule: a bare 10-digit national number gets
 * the India default (`91`) prepended, so `8737064453` stores and
 * sends as `918737064453`. Numbers that already carry a country
 * code (11–15 digits) pass through untouched — never
 * double-prefixed. Anything else (missing / malformed / wrong
 * length) returns null and callers fail closed.
 *
 * Examples: "8737064453" → "918737064453";
 * "919174158819" → "919174158819";
 * "+918737064453" → "918737064453".
 */
export function normalizeAgentWhatsappNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let sanitized = sanitizePhoneForMeta(value);
  if (!sanitized) return null;
  // Bare national number → default India country code. Only the
  // exact 10-digit shape qualifies; longer inputs are already
  // international and must not be touched.
  if (/^\d{10}$/.test(sanitized)) {
    sanitized = `${AGENT_NUMBER_DEFAULT_COUNTRY_CODE}${sanitized}`;
  }
  if (!isValidE164(sanitized)) return null;
  if (sanitized.length < 11 || sanitized.length > 15) return null;
  return sanitized;
}

/**
 * Display-only formatting for a stored (digits-only) reminder
 * number. NEVER alters the stored value — the scheduler, API, and
 * Settings all keep using the canonical digits form.
 *
 * Indian 12-digit numbers (`91` + 10 digits) render grouped as
 * `+91 63874 95389`; any other all-digit value renders as
 * `+<digits>`; non-digit input passes through untouched.
 */
export function formatAgentNumberForDisplay(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const digits = value.replace(/\D/g, "");
  if (!digits) return value;
  const inMatch = digits.match(/^91(\d{5})(\d{5})$/);
  if (inMatch) return `+91 ${inMatch[1]} ${inMatch[2]}`;
  return digits === value ? `+${digits}` : value;
}

/** Maximum reminder recipients per reminder / per user Settings list. */
export const MAX_REMINDER_RECIPIENTS = 10;

/**
 * Validate + normalize a candidate recipient LIST. Every entry is
 * normalized with normalizeAgentWhatsappNumber; duplicates collapse
 * by canonical digits with first-occurrence order preserved.
 * Invalid or empty entries REJECT the whole list with an error
 * naming the entry — user input is never silently discarded.
 * An empty array returns [] (callers that require a recipient
 * reject it themselves).
 */
export function normalizeRecipientPhones(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("Recipients must be a list of WhatsApp numbers.");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`Recipient ${index + 1} is empty — enter a WhatsApp number or remove the row.`);
    }
    const normalized = normalizeAgentWhatsappNumber(entry);
    if (!normalized) {
      throw new Error(
        `Recipient ${index + 1} ("${entry.trim()}") is not a valid WhatsApp number. Use international format with country code, e.g. +919876543210.`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  });
  if (out.length > MAX_REMINDER_RECIPIENTS) {
    throw new Error(`A reminder can have at most ${MAX_REMINDER_RECIPIENTS} recipients.`);
  }
  return out;
}

/**
 * Validate raw editor rows (strings as typed) into a canonical
 * recipient list, collecting PER-ROW errors instead of throwing:
 * blank rows among filled rows are errors, invalid rows name the
 * problem, later duplicates of an earlier canonical number are
 * flagged. Returns the de-duplicated canonical list (only rows
 * without errors contribute).
 */
export function validateRecipientRows(rows: string[]): {
  phones: string[];
  errors: Record<number, string>;
} {
  const errors: Record<number, string> = {};
  const phones: string[] = [];
  const seen = new Set<string>();
  const hasFilled = rows.some((r) => r.trim() !== "");
  rows.forEach((raw, i) => {
    const trimmed = raw.trim();
    if (trimmed === "") {
      if (hasFilled) errors[i] = "Enter a number or remove this row";
      return;
    }
    const normalized = normalizeAgentWhatsappNumber(trimmed);
    if (!normalized) {
      errors[i] = "Enter a valid WhatsApp number, e.g. +919876543210";
      return;
    }
    if (seen.has(normalized)) {
      errors[i] = "Duplicate number — each number can appear only once";
      return;
    }
    seen.add(normalized);
    phones.push(normalized);
  });
  if (phones.length > MAX_REMINDER_RECIPIENTS) {
    errors[-1] = `A reminder can have at most ${MAX_REMINDER_RECIPIENTS} recipients.`;
  }
  return { phones, errors };
}

/**
 * Tolerant reader for a STORED recipient_phones JSONB value:
 * returns the canonical list, or null when the value is not an
 * array at all (legacy rows). Invalid stored entries are dropped
 * (they were validated at write time; this only guards garbage).
 */
export function parseRecipientPhones(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const normalized = normalizeAgentWhatsappNumber(entry);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** Tolerant reader for stored recipient_deliveries JSONB. */
export function parseRecipientDeliveries(value: unknown): RecipientDelivery[] | null {
  if (!Array.isArray(value)) return null;
  const out: RecipientDelivery[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const phone = normalizeAgentWhatsappNumber(rec.phone);
    if (!phone) continue;
    const status =
      rec.status === "sent" || rec.status === "failed" ? rec.status : "pending";
    out.push({
      phone,
      status,
      attempts: typeof rec.attempts === "number" && Number.isFinite(rec.attempts) ? rec.attempts : 0,
      whatsapp_message_id:
        typeof rec.whatsapp_message_id === "string" ? rec.whatsapp_message_id : null,
      failure_reason: typeof rec.failure_reason === "string" ? rec.failure_reason : null,
      sent_at: typeof rec.sent_at === "string" ? rec.sent_at : null,
    });
  }
  return out;
}

/**
 * Resolve the effective recipient list for a stored row: the
 * multi-recipient snapshot when present and non-empty, else the
 * legacy single recipient_phone as a one-element list.
 */
export function resolveReminderRecipients(row: {
  recipient_phones?: unknown;
  recipient_phone?: string | null;
}): string[] {
  const list = parseRecipientPhones(row.recipient_phones);
  if (list && list.length > 0) return list;
  const single = normalizeAgentWhatsappNumber(row.recipient_phone);
  return single ? [single] : [];
}

/** Order-sensitive equality for two canonical recipient lists. */
export function recipientListsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((phone, i) => phone === b[i]);
}

/**
 * Reconcile stored delivery records with a (possibly edited)
 * recipient list: records for still-selected recipients are kept
 * verbatim (sent stays sent — never re-sent), removed recipients
 * drop out, newly selected recipients start pending. Failed
 * records for still-selected recipients are kept as failed; the
 * scheduler/manual retry re-attempts them when the parent row is
 * re-armed.
 */
export function mergeRecipientDeliveries(
  existing: RecipientDelivery[] | null | undefined,
  phones: string[],
): RecipientDelivery[] {
  const byPhone = new Map<string, RecipientDelivery>();
  for (const entry of existing ?? []) byPhone.set(entry.phone, entry);
  return phones.map(
    (phone) =>
      byPhone.get(phone) ?? {
        phone,
        status: "pending" as const,
        attempts: 0,
        whatsapp_message_id: null,
        failure_reason: null,
        sent_at: null,
      },
  );
}

/** Fresh pending delivery records for a recipient list. */
export function freshRecipientDeliveries(phones: string[]): RecipientDelivery[] {
  return phones.map((phone) => ({
    phone,
    status: "pending" as const,
    attempts: 0,
    whatsapp_message_id: null,
    failure_reason: null,
    sent_at: null,
  }));
}

/**
 * Validate create/edit input. contact_id is OPTIONAL (null/empty =
 * personal reminder with no customer context). scheduled_for must
 * be a future ISO instant (past times are rejected, never silently
 * shifted). Throws with a human-readable message.
 */
export function validateFollowupInput(
  input: FollowupInput,
  now: Date = new Date(),
): ValidFollowupInput {
  let contact_id: string | null = null;
  if (
    input.contact_id !== undefined &&
    input.contact_id !== null &&
    input.contact_id !== ""
  ) {
    if (typeof input.contact_id !== "string" || !input.contact_id) {
      throw new Error("Customer selection is invalid.");
    }
    contact_id = input.contact_id;
  }
  if (typeof input.scheduled_for !== 'string' || !input.scheduled_for) {
    throw new Error('Choose a date and time.');
  }
  const at = new Date(input.scheduled_for);
  if (Number.isNaN(at.getTime())) {
    throw new Error('Scheduled time is not a valid date.');
  }
  if (at.getTime() <= now.getTime()) {
    throw new Error('Scheduled time must be in the future.');
  }
  if (typeof input.message_text !== 'string' || !input.message_text.trim()) {
    throw new Error('Write a message for this reminder.');
  }
  const message_text = input.message_text.trim();
  if (message_text.length > FOLLOWUP_MESSAGE_MAX) {
    throw new Error(
      `Message must be ${FOLLOWUP_MESSAGE_MAX} characters or fewer.`,
    );
  }
  let template_name: string | null = null;
  let template_language: string | null = null;
  if (
    input.template_name !== undefined &&
    input.template_name !== null &&
    input.template_name !== ''
  ) {
    if (typeof input.template_name !== 'string' || !input.template_name.trim()) {
      throw new Error('Template name is invalid.');
    }
    template_name = input.template_name.trim();
    template_language =
      typeof input.template_language === 'string' && input.template_language.trim()
        ? input.template_language.trim()
        : 'en_US';
  }
  return {
    contact_id,
    scheduled_for: at.toISOString(),
    message_text,
    template_name,
    template_language,
  };
}
