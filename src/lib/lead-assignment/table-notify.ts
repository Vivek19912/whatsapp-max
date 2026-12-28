// ============================================================
// Per-table assignment notifications — durable outbox for assignee
// alerts the legacy Meta-only queue cannot carry:
//
//   * external recipients (custom email/phone — no login, no
//     profiles row, never an owner);
//   * Flow-table leads (no meta_lead_submissions row, so the legacy
//     UNIQUE(account_id, submission_id) queue cannot hold them);
//   * WhatsApp alerts to assignee phones.
//
// Every per-table assignment lands here — internal members,
// external recipients, Meta and Flow tables alike: one row per
// (lead, assignee, channel, recipient) for WhatsApp (the legacy
// primary phone plus every extra number), one row per
// (lead, assignee, channel) for email, so retries and duplicate
// deliveries collapse per recipient. The legacy account-level email queue
// is intentionally never consulted: the per-assignee toggles and
// the configured recipient below are the single authority, so one
// assignment can never produce two emails from two outboxes.
//
// Email reuses the account's SMTP sender with the per-table alert
// format. WhatsApp reuses the account's whatsapp_config sender +
// an admin-chosen APPROVED template. Assignment never throws
// because of notifications.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { findOrCreateContact } from "@/lib/api/v1/contacts";
import { getOrCreateConversation } from "@/lib/conversations/get-or-create";
import { isUniqueViolation } from "@/lib/contacts/dedupe";
import { decrypt } from "@/lib/whatsapp/encryption";
import { standardContactFromAnswers } from "@/lib/meta-lead-ads/normalize";
import {
  buildLeadDetailEntries,
  formatLeadDetailEntries,
  sanitizeLeadDetailsParameter,
  LEAD_DETAILS_NO_RESPONSES,
  type LeadDetailEntry,
} from "@/lib/meta-lead-ads/lead-details";
import {
  configuredAppOrigin,
  findLeadDetailsButtonIndex,
} from "./detail-link-url";
import {
  detailLinkExpiresAt,
  generateDetailLinkToken,
} from "./detail-link";
import { getMetaSmtpStatus } from "@/lib/meta-lead-ads/notify";
import { sendEmailViaSmtp } from "@/lib/email/send";
import {
  isValidE164,
  normalizePhone,
  sanitizePhoneForMeta,
} from "@/lib/whatsapp/phone-utils";
import { sendTemplateMessage } from "@/lib/whatsapp/meta-api";
import { extractVariableIndices } from "@/lib/whatsapp/template-validators";
import type { MessageTemplate, TemplateButton } from "@/types";
import type { TableAssigneeRow, TableConfigDetail } from "./table-config";
import { isValidAssigneeEmail, normalizeAssigneePhone } from "./table-validation";

export const TABLE_NOTIFY_MAX_ATTEMPTS = 5;
export const TABLE_NOTIFY_SWEEP_LIMIT = 20;

function notifyRetryDelayMs(attempt: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 15 * 60_000);
}

export interface EnqueueTableNotificationsResult {
  email: { enqueued: boolean; reason: string };
  whatsapp: {
    enqueued: boolean;
    reason: string;
    /**
     * Per-recipient outcome, one entry per configured WhatsApp
     * number (in configured order). A partial fan-out reports
     * enqueued=true when at least one recipient row was created.
     */
    recipients?: Array<{ phone: string; enqueued: boolean; reason: string }>;
  };
}

/**
 * Enqueue assignee alerts for one assignment. Idempotent per
 * (lead, assignee, channel). Never throws.
 */
export async function enqueueTableAssignmentNotifications(
  db: SupabaseClient,
  args: {
    accountId: string;
    detail: TableConfigDetail;
    assignee: TableAssigneeRow;
    runId: string;
    formId: string | null;
  },
): Promise<EnqueueTableNotificationsResult> {
  const out: EnqueueTableNotificationsResult = {
    email: { enqueued: false, reason: "skipped" },
    whatsapp: { enqueued: false, reason: "skipped" },
  };
  try {
    const { accountId, detail, assignee, runId, formId } = args;
    const channels: Array<"email" | "whatsapp"> = [];
    // The per-assignee toggles are the single authority for which
    // channels fire. The legacy account-level email queue is never
    // consulted here, so one assignment yields at most one email.
    if (assignee.notify_email) channels.push("email");
    if (assignee.notify_whatsapp) channels.push("whatsapp");
    if (channels.length === 0) return out;

    const ctx = await loadLeadContext(db, accountId, runId, formId, {
      includeLeadDetails: detail.include_complete_lead_details === true,
    });
    for (const channel of channels) {
      try {
        // WhatsApp fans out to EVERY configured number (one outbox
        // row per recipient, so each delivery is tracked and
        // retried independently). Email keeps the single-recipient
        // row it always had — untouched.
        const rows =
          channel === "whatsapp"
            ? buildWhatsappNotificationRows(detail, assignee, runId, ctx)
            : (() => {
                const single = buildNotificationRow(detail, assignee, runId, ctx, channel);
                return single ? [single] : [];
              })();
        if (rows.length === 0) {
          out[channel] = { enqueued: false, reason: "no-recipient" };
          continue;
        }
        let enqueuedCount = 0;
        const perRecipient: Array<{ phone: string; enqueued: boolean; reason: string }> = [];
        for (const row of rows) {
          const { error } = await db
            .from("lead_assignment_notifications")
            .insert(row);
          if (error) {
            if (isUniqueViolation(error)) {
              perRecipient.push({
                phone: String((row as Record<string, unknown>).to_phone ?? ""),
                enqueued: false,
                reason: "duplicate",
              });
              continue;
            }
            throw error;
          }
          enqueuedCount += 1;
          perRecipient.push({
            phone: String((row as Record<string, unknown>).to_phone ?? ""),
            enqueued: true,
            reason: "enqueued",
          });
        }
        if (channel === "whatsapp") {
          out.whatsapp = {
            enqueued: enqueuedCount > 0,
            reason:
              enqueuedCount === rows.length
                ? "enqueued"
                : enqueuedCount === 0
                  ? (perRecipient[0]?.reason ?? "error")
                  : "partial",
            recipients: perRecipient,
          };
        } else {
          out[channel] = {
            enqueued: enqueuedCount > 0,
            reason: enqueuedCount > 0 ? "enqueued" : "duplicate",
          };
        }
      } catch (err) {
        console.error(
          "[table-assign-notify] enqueue failed (assignment unaffected):",
          err instanceof Error ? err.message : err,
        );
        out[channel] = { enqueued: false, reason: "error" };
      }
    }
    return out;
  } catch (err) {
    console.error(
      "[table-assign-notify] enqueue failed (assignment unaffected):",
      err instanceof Error ? err.message : err,
    );
    return out;
  }
}

interface LeadContext {
  leadName: string | null;
  leadPhone: string | null;
  leadEmail: string | null;
  formName: string | null;
  tableName: string | null;
  receivedAt: string | null;
  /**
   * Frozen {{3}} details block, captured at enqueue when the
   * table's include-complete-details setting is on. Null means the
   * feature was off for this assignment (legacy two-variable send).
   */
  leadDetails: string | null;
  /**
   * Structured [{question, answer}] snapshot for the lead-details
   * webpage, captured at the same enqueue moment. Null = feature
   * off; [] = on but the lead answered nothing usable.
   */
  leadDetailEntries: LeadDetailEntry[] | null;
}

/**
 * Best-effort lead snapshot for the alert body (Meta + Flow).
 *
 * Resolution mirrors exactly what the Workspace table renders for
 * the same lead: the linked contact row first, then the run's own
 * stored answers (standard name/phone/email derivation). Leads
 * whose phone was never usable for a contact row — or whose run
 * was never contact-linked at all — still carry their real Name
 * and Phone Number in `flow_runs.vars`, and the table shows those
 * values. Reading only the contact row dropped them, producing
 * blank ("—") emails and failing the {{2}} WhatsApp variable for
 * leads the table displays perfectly well.
 */
async function loadLeadContext(
  db: SupabaseClient,
  accountId: string,
  runId: string,
  formId: string | null,
  opts?: { includeLeadDetails?: boolean },
): Promise<LeadContext> {
  const ctx: LeadContext = {
    leadName: null,
    leadPhone: null,
    leadEmail: null,
    formName: null,
    tableName: null,
    receivedAt: null,
    leadDetails: null,
    leadDetailEntries: null,
  };
  const includeLeadDetails = opts?.includeLeadDetails === true;
  try {
    const { data: run } = await db
      .from("flow_runs")
      .select("started_at, contact_id, vars")
      .eq("id", runId)
      .eq("account_id", accountId)
      .maybeSingle();
    const runRow = run as {
      started_at?: string | null;
      contact_id?: string | null;
      vars?: unknown;
    } | null;
    ctx.receivedAt = runRow?.started_at ?? null;
    // The run's own answers, keyed exactly as stored — the same
    // source the table's Name / Phone Number cells fall back to.
    // Meta-only (formId set): Flow-table run vars are arbitrary
    // flow data, so Flow tables keep the contact-only behavior
    // they always had.
    const answers: Record<string, string> = {};
    if (formId) {
      const rawVars = runRow?.vars;
      if (rawVars && typeof rawVars === "object" && !Array.isArray(rawVars)) {
        for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim() !== "" && k.trim() !== "") {
            answers[k.trim()] = v;
          }
        }
      }
    }
    const standard = standardContactFromAnswers(answers);
    let name: string | null = standard.name;
    let phone: string | null = standard.phone;
    let email: string | null = standard.email;
    if (runRow?.contact_id) {
      try {
        const { data: contact } = await db
          .from("contacts")
          .select("name, phone, email")
          .eq("id", runRow.contact_id)
          .eq("account_id", accountId)
          .maybeSingle();
        const c = contact as {
          name?: string | null;
          phone?: string | null;
          email?: string | null;
        } | null;
        // Contact row wins (same precedence as the table); a
        // contact-lookup failure must not discard the answers.
        if (typeof c?.name === "string" && c.name.trim() !== "") name = c.name.trim();
        if (typeof c?.phone === "string" && c.phone.trim() !== "") phone = c.phone.trim();
        if (typeof c?.email === "string" && c.email.trim() !== "") email = c.email.trim();
      } catch (contactErr) {
        console.error(
          "[table-assign-notify] contact lookup failed (answers fallback kept):",
          contactErr instanceof Error ? contactErr.message : contactErr,
        );
      }
    }
    ctx.leadName = name;
    ctx.leadPhone = phone;
    ctx.leadEmail = email;
    if (formId) {
      const { data: form } = await db
        .from("meta_lead_forms")
        .select("form_name, questions")
        .eq("id", formId)
        .eq("account_id", accountId)
        .maybeSingle();
      const formRow = form as {
        form_name?: string | null;
        questions?: unknown;
      } | null;
      ctx.formName = formRow?.form_name ?? null;
      if (includeLeadDetails) {
        // Freeze the {{3}} block NOW, from this lead's own stored
        // submission (raw field_data first, normalized answers as
        // fallback) and the form's current questions. The cron
        // drain later sends this snapshot verbatim — it never
        // re-derives from metadata that may have been re-synced.
        let fieldData: unknown = null;
        let submissionAnswers: Record<string, unknown> | null = null;
        try {
          const { data: submission } = await db
            .from("meta_lead_submissions")
            .select("field_data, answers")
            .eq("flow_run_id", runId)
            .eq("account_id", accountId)
            .maybeSingle();
          const subRow = submission as {
            field_data?: unknown;
            answers?: Record<string, unknown> | null;
          } | null;
          fieldData = subRow?.field_data ?? null;
          submissionAnswers = subRow?.answers ?? null;
        } catch {
          // Fall through to the run-vars answers already extracted.
        }
        const entries = buildLeadDetailEntries({
          fieldData,
          answers: submissionAnswers ?? answers,
          questions: formRow?.questions ?? null,
        });
        ctx.leadDetailEntries = entries;
        ctx.leadDetails = formatLeadDetailEntries(entries);
      }
    }
    const { data: flow } = await db
      .from("flows")
      .select("name")
      .eq("account_id", accountId)
      .limit(1);
    void flow;
  } catch {
    // Snapshot is best-effort; the alert still sends with ids.
  }
  // Feature on but snapshot capture failed: send the agreed
  // fallback text rather than silently reverting to a two-variable
  // alert the salesperson was promised details on.
  if (includeLeadDetails && formId && ctx.leadDetails === null) {
    ctx.leadDetails = LEAD_DETAILS_NO_RESPONSES;
    ctx.leadDetailEntries = [];
  }
  return ctx;
}

function buildNotificationRow(
  detail: TableConfigDetail,
  assignee: TableAssigneeRow,
  runId: string,
  ctx: LeadContext,
  channel: "email" | "whatsapp",
): Record<string, unknown> | null {
  const nowIso = new Date().toISOString();
  const base = {
    account_id: detail.account_id,
    config_id: detail.id,
    assignee_id: assignee.id,
    flow_id: detail.flow_id,
    flow_run_id: runId,
    form_id: detail.form_db_id,
    channel,
    lead_name: ctx.leadName,
    lead_phone: ctx.leadPhone,
    lead_details: ctx.leadDetails,
    lead_details_structured: ctx.leadDetailEntries,
    max_attempts: TABLE_NOTIFY_MAX_ATTEMPTS,
    queued_at: nowIso,
    next_attempt_at: nowIso,
  };
  if (channel === "email") {
    // Internal members: resolve from the roster at send time; the
    // enqueue-time snapshot is the fallback. External recipients
    // use their configured address directly.
    const toEmail = assignee.email?.trim() || null;
    if (!assignee.user_id && !toEmail) return null;
    return {
      ...base,
      recipient_key: "",
      to_email: toEmail,
      subject: `New lead assigned: ${ctx.leadName ?? ctx.leadPhone ?? "a new lead"}`,
      body:
        `Hi ${assignee.display_name},\n\n` +
        `A new lead was assigned to you.\n` +
        `Name: ${ctx.leadName ?? "—"}\n` +
        `Phone: ${ctx.leadPhone ?? "—"}\n` +
        (ctx.formName ? `Table: ${ctx.formName}\n` : "") +
        `Received: ${ctx.receivedAt ?? "—"}\n`,
    };
  }
  // WhatsApp rows enqueue on the phone number alone: a missing
  // template, sender, or approval fails LOUDLY at send time (visible
  // in the deliveries panel) instead of silently never existing.
  if (!assignee.phone) return null;
  return {
    ...base,
    recipient_key: assignee.phone,
    to_phone: assignee.phone,
    template_name: detail.whatsapp_template_name,
    template_language: detail.whatsapp_template_language,
  };
}

/**
 * One outbox row per registered WhatsApp number of the assignee.
 * Recipients resolve from EVERY number shown in the Assignment
 * configuration — the legacy `phone` column FIRST, then each
 * `assignee.whatsapp_numbers` entry in configured order (per-number
 * template, falling back to the config-level template when a
 * number has none). Numbers are normalized (E.164) and deduplicated
 * by digits, so `+918825069554`, `918825069554`, and
 * `+91 88250 69554` collapse to a single recipient and one number
 * can never receive the same alert twice. Blank entries are
 * skipped; non-empty entries that cannot be normalized keep their
 * trimmed value and fail individually at send time (recorded on
 * their own row) without blocking the other recipients.
 * Every row carries recipient_key (the send-time number) so the
 * UNIQUE(account, run, assignee, channel, recipient_key) key
 * dedupes per recipient: a retry re-enqueues nothing, while a
 * second number still gets its own row.
 */
function buildWhatsappNotificationRows(
  detail: TableConfigDetail,
  assignee: TableAssigneeRow,
  runId: string,
  ctx: LeadContext,
): Array<Record<string, unknown>> {
  const nowIso = new Date().toISOString();
  const base = {
    account_id: detail.account_id,
    config_id: detail.id,
    assignee_id: assignee.id,
    flow_id: detail.flow_id,
    flow_run_id: runId,
    form_id: detail.form_db_id,
    channel: "whatsapp",
    lead_name: ctx.leadName,
    lead_phone: ctx.leadPhone,
    lead_details: ctx.leadDetails,
    lead_details_structured: ctx.leadDetailEntries,
    max_attempts: TABLE_NOTIFY_MAX_ATTEMPTS,
    queued_at: nowIso,
    next_attempt_at: nowIso,
  };
  // All registered numbers for THIS assignee only — legacy primary
  // first, then extras. Never another assignee's numbers (the
  // caller passes a single assignee row), never frontend-supplied
  // numbers (every value comes from the server-side config row).
  const candidates: Array<{
    phone: string;
    template_name: string | null;
    template_language: string;
  }> = [];
  if (typeof assignee.phone === "string" && assignee.phone.trim() !== "") {
    candidates.push({
      phone: assignee.phone.trim(),
      template_name: null,
      template_language: detail.whatsapp_template_language,
    });
  }
  const extra = Array.isArray(assignee.whatsapp_numbers)
    ? assignee.whatsapp_numbers
    : [];
  for (const r of extra) {
    if (!r || typeof r.phone !== "string" || r.phone.trim() === "") continue;
    candidates.push({
      phone: r.phone.trim(),
      template_name: r.template_name ?? null,
      template_language: r.template_language || detail.whatsapp_template_language,
    });
  }
  const seen = new Set<string>();
  const rows: Array<Record<string, unknown>> = [];
  for (const c of candidates) {
    // Canonical E.164 when possible (`+917006894931`); otherwise
    // the trimmed value (send-time validation fails that row
    // alone with a recorded error — other recipients proceed).
    const normalized = normalizeAssigneePhone(c.phone) ?? c.phone;
    const key = normalizePhone(normalized);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      ...base,
      recipient_key: normalized,
      to_phone: normalized,
      template_name: c.template_name ?? detail.whatsapp_template_name,
      template_language: c.template_language || detail.whatsapp_template_language,
    });
  }
  return rows;
}

export interface TableNotifyDrainResult {
  sent: number;
  failed: number;
  skippedNoConfig: number;
}

/**
 * Send due assignee alerts (email via SMTP, WhatsApp via the
 * account sender + approved template). Never throws for per-row
 * failures. Called by the existing meta-lead-ads cron sweep —
 * same cadence, no new scheduler.
 */
export async function drainTableAssignmentNotifications(
  db: SupabaseClient,
  limit = TABLE_NOTIFY_SWEEP_LIMIT,
): Promise<TableNotifyDrainResult> {
  const result: TableNotifyDrainResult = { sent: 0, failed: 0, skippedNoConfig: 0 };
  const nowIso = new Date().toISOString();

  await db
    .from("lead_assignment_notifications")
    .update({ status: "queued", next_attempt_at: nowIso, updated_at: nowIso })
    .eq("status", "sending")
    .lte("updated_at", new Date(Date.now() - 10 * 60_000).toISOString());

  const { data: due, error } = await db
    .from("lead_assignment_notifications")
    .select("*")
    .in("status", ["queued", "failed"])
    .lte("next_attempt_at", nowIso)
    .order("next_attempt_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("[table-assign-notify] due-jobs scan failed:", error.message);
    return result;
  }

  for (const row of ((due ?? []) as Array<Record<string, unknown>>)) {
    const attempt = (typeof row.attempt === "number" ? row.attempt : 0) + 1;
    const { data: claimed } = await db
      .from("lead_assignment_notifications")
      .update({ status: "sending", attempt, updated_at: nowIso })
      .eq("id", row.id as string)
      .in("status", ["queued", "failed"])
      .lte("next_attempt_at", nowIso)
      .select("id")
      .maybeSingle();
    if (!claimed) continue;

    try {
      if (row.channel === "email") {
        await sendAssignmentEmail(db, row, nowIso);
      } else {
        await sendAssignmentWhatsapp(db, row);
      }
      await db
        .from("lead_assignment_notifications")
        .update({
          status: "sent",
          sent_at: nowIso,
          last_error: null,
          next_attempt_at: null,
          updated_at: nowIso,
        })
        .eq("id", row.id as string);
      result.sent += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const terminal =
        /no valid|not configured|no longer|not approved|can(?:not)? be sent|terminal/i.test(message) ||
        attempt >= (typeof row.max_attempts === "number" ? row.max_attempts : TABLE_NOTIFY_MAX_ATTEMPTS);
      await db
        .from("lead_assignment_notifications")
        .update({
          // Keep the full provider/validation detail (column is
          // TEXT): the dialog shows the whole message on hover so
          // owners can diagnose without guessing from a prefix.
          status: "failed",
          last_error: message.slice(0, 2000),
          failed_at: terminal ? nowIso : null,
          next_attempt_at: terminal
            ? null
            : new Date(Date.now() + notifyRetryDelayMs(attempt)).toISOString(),
          updated_at: nowIso,
        })
        .eq("id", row.id as string);
      if (terminal && typeof row.detail_token_hash === "string" && row.detail_token_hash !== "") {
        // The row will never be sent again: kill its detail link
        // so a hash left behind by the final attempt can never
        // be redeemed. Best-effort — the failure state above is
        // already recorded and must not be masked.
        try {
          await db
            .from("lead_assignment_notifications")
            .update({ detail_link_revoked_at: nowIso })
            .eq("id", row.id as string);
        } catch {
          // Intentionally swallowed (see above).
        }
      }
      result.failed += 1;
      console.error(
        `[table-assign-notify] job ${row.id} failed (attempt ${attempt}): ${message.slice(0, 200)}`,
      );
    }
  }
  return result;
}

async function resolveInternalEmail(
  db: SupabaseClient,
  accountId: string,
  userId: string,
): Promise<string | null> {
  const { data } = await db
    .from("profiles")
    .select("email")
    .eq("account_id", accountId)
    .eq("user_id", userId)
    .maybeSingle();
  const email = (data as { email?: unknown } | null)?.email;
  return typeof email === "string" && email.trim() !== "" ? email.trim() : null;
}

async function sendAssignmentEmail(
  db: SupabaseClient,
  row: Record<string, unknown>,
  nowIso: string,
): Promise<void> {
  const accountId = row.account_id as string;
  let to = typeof row.to_email === "string" ? row.to_email.trim() : "";
  const userId = row.assignee_id as string | null;
  // The queued snapshot is authoritative: an explicitly configured
  // address always wins and is never replaced. The roster is only
  // a fallback when the assignee row carries no address (e.g. saved
  // before the field existed, or fixed after enqueue), so a roster
  // edit can never override — or leak another person's address
  // into — this delivery.
  if (!to && userId) {
    const { data: assignee } = await db
      .from("lead_assignment_table_assignees")
      .select("user_id")
      .eq("id", userId)
      .maybeSingle();
    const linkedUserId = (assignee as { user_id?: string | null } | null)?.user_id;
    if (linkedUserId) {
      const live = await resolveInternalEmail(db, accountId, linkedUserId);
      if (live) to = live;
    }
  }
  if (!to || !isValidAssigneeEmail(to)) {
    throw new Error("no valid salesperson email address for this lead");
  }
  const smtp = getMetaSmtpStatus();
  if (!smtp.configured) throw new Error(smtp.error ?? "SMTP is not configured.");
  const subject =
    typeof row.subject === "string" && row.subject.trim() !== ""
      ? row.subject
      : "New lead assigned to you";
  const body =
    typeof row.body === "string" && row.body !== ""
      ? row.body
      : "A new lead was assigned to you in LeadFix.";
  await sendEmailViaSmtp({ to, subject, text: body, html: `<pre>${escapeHtml(body)}</pre>` });
  void nowIso;
}

async function sendAssignmentWhatsapp(
  db: SupabaseClient,
  row: Record<string, unknown>,
): Promise<void> {
  const accountId = row.account_id as string;
  const phone =
    typeof row.to_phone === "string" ? sanitizePhoneForMeta(row.to_phone) : "";
  if (!phone || !isValidE164(phone)) {
    throw new Error("Assignee has no valid international phone number; cannot send WhatsApp.");
  }
  const templateName =
    typeof row.template_name === "string" ? row.template_name : "";
  const templateLanguage =
    typeof row.template_language === "string" ? row.template_language : "en_US";
  if (!templateName) {
    throw new Error("No WhatsApp template is configured for this table; cannot send WhatsApp.");
  }
  const { data: config, error: configErr } = await db
    .from("whatsapp_config")
    .select("access_token, phone_number_id")
    .eq("account_id", accountId)
    .maybeSingle();
  if (configErr) throw configErr;
  if (!config) {
    throw new Error("WhatsApp is not configured for this account yet; will retry.");
  }
  const cfg = config as { access_token: string; phone_number_id: string };
  let accessToken: string;
  try {
    accessToken = decrypt(cfg.access_token);
  } catch {
    throw new Error("WhatsApp credentials cannot be decrypted; reconnect WhatsApp.");
  }
  // The template's ACTUAL structure drives the send: body
  // parameters are built from its real variable slots (never a
  // hardcoded count), so a 2-variable template like
  // `new_lead_notification` gets exactly two BODY values instead of
  // tripping Meta #132000 (parameter count mismatch).
  const { data: templateRow } = await db
    .from("message_templates")
    .select(
      "name, status, language, body_text, header_type, header_content, header_media_url, header_filename, buttons",
    )
    .eq("account_id", accountId)
    .eq("name", templateName)
    .eq("language", templateLanguage)
    .maybeSingle();
  const template = templateRow as (MessageTemplate & {
    status?: string;
  }) | null;
  if (!template || !template.name) {
    throw new Error(
      `Template "${templateName}" (${templateLanguage}) no longer exists; update this table's assignment settings.`,
    );
  }
  if (template.status !== "APPROVED") {
    throw new Error(
      `Template "${templateName}" (${templateLanguage}) is ${template.status ?? "not approved"}; only APPROVED templates can be sent.`,
    );
  }
  const leadName =
    typeof row.lead_name === "string" && row.lead_name.trim() !== ""
      ? row.lead_name.trim()
      : "a new lead";
  const leadPhone =
    typeof row.lead_phone === "string" && row.lead_phone.trim() !== ""
      ? row.lead_phone.trim()
      : "";
  // Validates before any Meta call: unsatisfiable templates fail
  // here with an actionable message (terminal — retrying the same
  // snapshot can never heal it) instead of a #132000 from Meta.
  // Enqueue-time {{3}} snapshot; null = feature was off for this
  // assignment (legacy two-variable behaviour, unchanged). When
  // the effective template is link-mode, the snapshot still gates
  // "feature on" but its text is NOT sent — answers live behind
  // the tokenized page instead.
  const leadDetails = typeof row.lead_details === "string" ? row.lead_details : null;
  const sendParams = buildAssignmentSendParams(
    template,
    templateName,
    templateLanguage,
    leadName,
    leadPhone,
    leadDetails,
  );
  const body = sendParams.body;
  let buttonParams: Record<number, string> | undefined;
  if (sendParams.linkButtonIndex !== null) {
    // Generate the bearer token NOW (first applicable attempt),
    // persist only its hash + expiry BEFORE calling Meta, and
    // send the plaintext solely as the URL button suffix. The
    // drain claimed this row (status "sending"), so this worker
    // owns the rotation; a retry replaces the hash wholesale —
    // a token that never reached a recipient simply dies.
    const generated = generateDetailLinkToken();
    const { error: tokenErr } = await db
      .from("lead_assignment_notifications")
      .update({
        detail_token_hash: generated.hash,
        detail_link_expires_at: detailLinkExpiresAt().toISOString(),
        detail_link_revoked_at: null,
      })
      .eq("id", row.id as string);
    if (tokenErr) {
      throw new Error("Lead details link could not be prepared; will retry.");
    }
    buttonParams = { [sendParams.linkButtonIndex]: generated.token };
  }
  const sendResult = await sendTemplateMessage({
    phoneNumberId: cfg.phone_number_id,
    accessToken,
    to: phone,
    templateName,
    language: templateLanguage,
    template,
    messageParams: buttonParams ? { body, buttonParams } : { body },
  });
  // Best-effort Inbox mirror: the salesperson's thread must show the
  // alert like any other outbound template (same columns, same
  // renderer). Never throws — the Meta send already succeeded, and a
  // persistence hiccup must not mark the row failed (which would
  // retry the Meta send and double-notify the salesperson).
  await persistAssignmentWhatsappToInbox(db, {
    accountId,
    row,
    template,
    bodyValues: body,
    providerMessageId: sendResult.messageId,
    salespersonPhone: row.to_phone as string,
    // Rendered as a human-readable note only — the plaintext
    // token is never written to the Inbox message.
    hasDetailLink: sendParams.linkButtonIndex !== null,
  });
}

/**
 * Render the assignment template body with its resolved BODY values,
 * so the Inbox row shows what the salesperson received. Falls back to
 * `[templateName]` when the template has no body text.
 */
export function renderAssignmentTemplateText(
  bodyText: string | null | undefined,
  bodyValues: string[],
): string {
  const body = typeof bodyText === "string" ? bodyText : "";
  if (!body) return "";
  return body.replace(/\{\{(\d+)\}\}/g, (placeholder, rawIndex: string) => {
    const value = bodyValues[Number(rawIndex) - 1];
    return value === undefined ? placeholder : value;
  });
}

function guessAssignmentMediaMime(
  headerType: string,
  url: string,
): string | null {
  const lower = url.toLowerCase().split("?")[0];
  if (headerType === "image") {
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    return "image/jpeg";
  }
  if (headerType === "video") return "video/mp4";
  if (headerType === "document") {
    if (lower.endsWith(".pdf")) return "application/pdf";
    return "application/octet-stream";
  }
  return null;
}

function assignmentTemplateMedia(template: Pick<
  MessageTemplate,
  "header_type" | "header_media_url" | "header_filename"
>): { media_url: string; media_mime_type: string | null; media_file_name: string | null } | null {
  const headerType = template.header_type;
  const url =
    typeof template.header_media_url === "string"
      ? template.header_media_url.trim()
      : "";
  if (
    (headerType === "image" || headerType === "video" || headerType === "document") &&
    url !== ""
  ) {
    const lower = url.toLowerCase().split("?")[0];
    // Prefer the template's saved filename (configure-once); fall
    // back to the URL basename for legacy rows without one.
    const savedName =
      typeof template.header_filename === "string"
        ? template.header_filename.trim()
        : "";
    const fileName =
      headerType === "document"
        ? savedName || lower.split("/").pop()?.split("%2F").pop() || "Attachment"
        : null;
    return {
      media_url: url,
      media_mime_type: guessAssignmentMediaMime(headerType, url),
      media_file_name: fileName,
    };
  }
  return null;
}

async function resolveAssignmentAuditUser(
  db: SupabaseClient,
  accountId: string,
  flowRunId: unknown,
): Promise<string> {
  try {
    if (typeof flowRunId === "string" && flowRunId !== "") {
      const { data } = await db
        .from("flow_runs")
        .select("user_id")
        .eq("id", flowRunId)
        .maybeSingle();
      const userId = (data as { user_id?: unknown } | null)?.user_id;
      if (typeof userId === "string" && userId !== "") return userId;
    }
  } catch {
    // Fall through to profile fallback.
  }
  try {
    const { data } = await db
      .from("profiles")
      .select("user_id")
      .eq("account_id", accountId)
      .limit(1)
      .maybeSingle();
    const userId = (data as { user_id?: unknown } | null)?.user_id;
    if (typeof userId === "string" && userId !== "") return userId;
  } catch {
    // Fall through to empty audit id (same convention as the queue).
  }
  return "";
}

/**
 * Best-effort Inbox mirror for a salesperson assignment alert. Resolves
 * the salesperson contact (recipient phone ONLY — never the lead),
 * reuses the one-conversation-per-(account, contact) thread, and
 * inserts a normal outbound `template` row keyed on the Meta wamid so
 * SENT → DELIVERED → READ advances on the same row. Never throws and
 * never duplicates: same (conversation, message_id) returns early.
 */
export async function persistAssignmentWhatsappToInbox(
  db: SupabaseClient,
  args: {
    accountId: string;
    row: Record<string, unknown>;
    template: Pick<
      MessageTemplate,
      "header_type" | "header_media_url" | "body_text" | "name"
    >;
    bodyValues: string[];
    providerMessageId: string;
    salespersonPhone: string;
    /**
     * Link mode was used: the WhatsApp message carried a
     * "View Lead Details" button instead of inline answers.
     * The mirror notes that fact in plain text — it never
     * stores the bearer token itself.
     */
    hasDetailLink?: boolean;
  },
): Promise<{ messageId: string } | null> {
  try {
    const { accountId, row, template, bodyValues, providerMessageId, salespersonPhone } =
      args;
    if (!providerMessageId || !salespersonPhone) return null;
    const auditUserId = await resolveAssignmentAuditUser(
      db,
      accountId,
      row.flow_run_id,
    );
    let contactName: string | null = null;
    try {
      const assigneeId = row.assignee_id;
      if (typeof assigneeId === "string" && assigneeId !== "") {
        const { data } = await db
          .from("lead_assignment_table_assignees")
          .select("display_name")
          .eq("id", assigneeId)
          .maybeSingle();
        const displayName = (data as { display_name?: unknown } | null)?.display_name;
        if (typeof displayName === "string" && displayName.trim() !== "") {
          contactName = displayName.trim();
        }
      }
    } catch {
      // Name is cosmetic; the phone is the identity.
    }
    let contactId: string;
    try {
      const found = await findOrCreateContact(db, accountId, auditUserId, {
        phone: salespersonPhone,
        name: contactName ?? salespersonPhone,
      });
      contactId = found.id;
    } catch (err) {
      console.error(
        "[table-assign-notify] inbox mirror skipped (contact unresolved):",
        err instanceof Error ? err.message : err,
      );
      return null;
    }
    const resolved = await getOrCreateConversation(
      db,
      accountId,
      contactId,
      auditUserId,
    );
    if (!resolved) return null;
    const conversationId = resolved.conversation.id as string;
    const { data: existing } = await db
      .from("messages")
      .select("id")
      .eq("conversation_id", conversationId)
      .eq("message_id", providerMessageId)
      .maybeSingle();
    if (existing) return { messageId: (existing as { id: string }).id };
    const renderedBase =
      renderAssignmentTemplateText(template.body_text, bodyValues) ||
      `[${template.name}]`;
    const rendered = args.hasDetailLink
      ? `${renderedBase}\n(View Lead Details link was sent with the WhatsApp button.)`
      : renderedBase;
    const media = assignmentTemplateMedia(template);
    const { data: inserted, error: insertErr } = await db
      .from("messages")
      .insert({
        conversation_id: conversationId,
        sender_type: "agent",
        content_type: "template",
        content_text: rendered,
        template_name: template.name,
        message_id: providerMessageId,
        status: "sent",
        media_url: media?.media_url ?? null,
        media_mime_type: media?.media_mime_type ?? null,
        media_file_name: media?.media_file_name ?? null,
      })
      .select("id")
      .single();
    if (insertErr || !inserted) return null;
    await db
      .from("conversations")
      .update({
        last_message_text: rendered,
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", conversationId);
    return { messageId: (inserted as { id: string }).id };
  } catch (err) {
    console.error(
      "[table-assign-notify] inbox mirror failed (alert already sent):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Body text sent in {{3}} when a template carries BOTH a valid
 * lead-details URL button and a {{3}} body variable: link mode
 * wins (details are never duplicated), but Meta still requires
 * a value for every declared body variable, so the slot points
 * at the button instead of carrying the answers.
 */
export const ASSIGNMENT_LINK_POINTER_TEXT =
  "Please open the View Lead Details button below for the form responses.";

type AssignmentTemplateShape = Pick<
  MessageTemplate,
  "body_text" | "header_type" | "header_content" | "buttons"
>;

function buildAssignmentBodyValues(
  template: AssignmentTemplateShape,
  templateName: string,
  templateLanguage: string,
  leadName: string,
  leadPhone: string,
  leadDetails: string | null | undefined,
  linkButtonIndex: number | null,
): string[] {
  const label = `"${templateName}" (${templateLanguage})`;
  const name = typeof leadName === "string" ? leadName : "";
  const phone = typeof leadPhone === "string" ? leadPhone.trim() : "";
  const bodyText =
    typeof template.body_text === "string" ? template.body_text : "";
  const bodyIndices = extractVariableIndices(bodyText);
  // Meta numbers body variables sequentially from {{1}} — a gap
  // would silently shift values into the wrong slots, so reject it
  // here instead of guessing.
  if (bodyIndices.length > 0 && !bodyIndices.every((n, i) => n === i + 1)) {
    throw new Error(
      `Template ${label} cannot be sent: body variables must run {{1}}..{{${bodyIndices.length}}} without gaps. Re-sync the template from Meta, then retry.`,
    );
  }
  const detailsOn = typeof leadDetails === "string";
  const linkMode = detailsOn && linkButtonIndex !== null;
  if (detailsOn && !linkMode && !bodyIndices.includes(3)) {
    // Never silently drop the promised details: an enabled table
    // whose effective template has neither a {{3}} slot nor a
    // valid lead-details URL button fails loudly (terminal)
    // instead of sending a details-free alert.
    throw new Error(
      `Template ${label} cannot be sent with complete lead details: it has no {{3}} details variable. Choose a template with a third {{3}} variable for the form responses, or turn off Include Complete Lead Details.`,
    );
  }
  // Defensive send-time sanitization: snapshots enqueued before
  // the single-line formatter existed may still hold multiline
  // text, which Meta rejects with #132018 (no new-line/tab chars
  // or >4 consecutive spaces in a parameter). Sanitize the
  // outgoing value only — the stored snapshot is never rewritten.
  // An empty result still falls back, so {{3}} is never empty.
  const sanitizedDetails = detailsOn ? sanitizeLeadDetailsParameter(leadDetails) : "";
  const detailsValue =
    sanitizedDetails !== "" ? sanitizedDetails : LEAD_DETAILS_NO_RESPONSES;
  const body: string[] = [];
  for (const n of bodyIndices) {
    if (n === 1) {
      body.push(name);
    } else if (n === 2) {
      if (!phone) {
        throw new Error(
          `Template ${label} cannot be sent: it needs the lead's phone number for {{2}} but this lead has none. Update the lead's contact details, then retry.`,
        );
      }
      body.push(phone);
    } else if (n === 3 && detailsOn) {
      body.push(linkMode ? ASSIGNMENT_LINK_POINTER_TEXT : detailsValue);
    } else {
      throw new Error(
        detailsOn
          ? `Template ${label} cannot be sent: variable {{${n}}} has no assignment-notification value (only lead name {{1}}, lead phone {{2}} and lead details {{3}} are available). Choose a template that needs at most those three.`
          : `Template ${label} cannot be sent: variable {{${n}}} has no assignment-notification value (only lead name {{1}} and lead phone {{2}} are available). Choose a template that needs at most those two.`,
      );
    }
  }
  if (
    template.header_type === "text" &&
    extractVariableIndices(
      typeof template.header_content === "string"
        ? template.header_content
        : "",
    ).length > 0
  ) {
    throw new Error(
      `Template ${label} cannot be sent: its text header needs a variable value that assignment notifications do not provide. Choose a template without header variables.`,
    );
  }
  const buttons: TemplateButton[] = Array.isArray(template.buttons)
    ? template.buttons
    : [];
  buttons.forEach((btn, idx) => {
    if (
      btn &&
      btn.type === "URL" &&
      typeof btn.url === "string" &&
      extractVariableIndices(btn.url).length > 0
    ) {
      // The one validated lead-details button is satisfied by the
      // caller's buttonParams; every other dynamic URL button
      // still has no assignment-time value.
      if (linkMode && idx === linkButtonIndex) return;
      if (!detailsOn && btn.url.includes("/lead-details/")) {
        // The lead-details button specifically: its token is only
        // minted when the table opted into complete lead details,
        // so an OFF row carrying this template can never send.
        throw new Error(
          `Template ${label} cannot be sent: its View Lead Details URL button needs a token that is only generated when Include Complete Lead Details is enabled for this table. Turn on Include Complete Lead Details, or choose a template without a dynamic URL button.`,
        );
      }
      throw new Error(
        `Template ${label} cannot be sent: a URL button needs a variable value that assignment notifications do not provide. Choose a template without URL-button variables.`,
      );
    }
  });
  return body;
}

/**
 * BODY values for one assignment notification, derived from the
 * template's ACTUAL variable slots. Assignment notifications carry
 * the lead's name ({{1}}) and phone number ({{2}}), plus — only
 * when the table opted into complete lead details — the frozen
 * form-responses block ({{3}}). Anything beyond that —
 * further body variables, text-header variables, URL-button
 * variables — has no assignment-time value, so such templates are
 * rejected here (before Meta is called) with an actionable,
 * terminal error instead of Meta #132000. Pure (unit-testable).
 *
 * This legacy entry point never resolves link mode (dynamic URL
 * buttons are rejected, as before); the send path uses
 * buildAssignmentSendParams below.
 */
export function buildAssignmentBodyParams(
  template: AssignmentTemplateShape,
  templateName: string,
  templateLanguage: string,
  leadName: string,
  leadPhone: string,
  /**
   * Enqueue-time {{3}} details snapshot. `undefined`/`null` = the
   * complete-details feature was OFF for this assignment (legacy
   * behaviour: {{1}}/{{2}} only, {{3}} rejected as before). Any
   * string — including "" — means ON: {{3}} is required and an
   * empty snapshot falls back to LEAD_DETAILS_NO_RESPONSES.
   */
  leadDetails?: string | null,
): string[] {
  return buildAssignmentBodyValues(
    template,
    templateName,
    templateLanguage,
    leadName,
    leadPhone,
    leadDetails,
    null,
  );
}

export interface AssignmentSendParams {
  body: string[];
  /**
   * Index of the validated lead-details URL button in the
   * template's stored buttons array, or null for inline/legacy
   * mode. The caller supplies the token via buttonParams.
   */
  linkButtonIndex: number | null;
}

/**
 * Full send parameters for one assignment notification. When the
 * complete-details feature is ON and the effective template has
 * a valid dynamic Leadfix URL button, LINK MODE wins over inline
 * {{3}} (details are never duplicated): body carries only
 * {{1}}/{{2}} (plus the pointer text if the template also
 * declares {{3}}), and linkButtonIndex identifies the button
 * whose URL suffix receives the token. Otherwise this is exactly
 * buildAssignmentBodyParams. Pure (unit-testable); the caller
 * generates/persists any token.
 */
export function buildAssignmentSendParams(
  template: AssignmentTemplateShape,
  templateName: string,
  templateLanguage: string,
  leadName: string,
  leadPhone: string,
  leadDetails?: string | null,
  appOrigin?: string,
): AssignmentSendParams {
  const linkButtonIndex =
    typeof leadDetails === "string"
      ? findLeadDetailsButtonIndex(
          (template.buttons ?? []) as Array<{ type?: unknown; url?: unknown }>,
          appOrigin ?? configuredAppOrigin(),
        )
      : null;
  const body = buildAssignmentBodyValues(
    template,
    templateName,
    templateLanguage,
    leadName,
    leadPhone,
    leadDetails,
    linkButtonIndex,
  );
  return { body, linkButtonIndex };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
