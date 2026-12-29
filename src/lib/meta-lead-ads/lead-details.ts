// ============================================================
// Meta Lead Ads — formatted lead details for WhatsApp alerts.
//
// Builds the single {{3}} template-variable block carrying every
// ANSWERED Instant Form question for one lead: "Label: value"
// pairs joined by " | " on ONE line, in form order. Meta rejects
// template parameters containing new-line/tab characters or more
// than 4 consecutive spaces (#132018), so the block is always
// single-line (see sanitizeLeadDetailsParameter). Pure and
// dependency-light — unit tested directly.
//
// Sources, in priority order:
//   1. Raw `field_data` ([{ name, values[] }]) — loss-free:
//      duplicate questions and multi-value answers survive here
//      even where the normalized answers map collapsed them.
//   2. Normalized answers (`meta_lead_submissions.answers` or
//      `flow_runs.vars`) — legacy fallback for leads ingested
//      before raw field_data was retained.
//
// Filtering is deliberately NOT truthiness-based: a value is
// usable iff it exists and its string form is non-blank after
// trimming, so "0" and "false" survive while null / undefined /
// "" / whitespace-only are excluded.
//
// Identity questions (name/phone) are skipped: the assignment
// template already carries them as {{1}} / {{2}}.
// ============================================================

import {
  META_IDENTITY_ANSWER_KEYS,
  sanitizeQuestionKey,
} from "./normalize";
import {
  buildOptionLabelMap,
  choiceQuestionKeys,
  mapAnswerValue,
  type StoredFormQuestion,
} from "./option-labels";
import { questionVarKeys } from "./virtual-flow";

/** Sent in {{3}} when a lead answered no (non-identity) questions. */
export const LEAD_DETAILS_NO_RESPONSES = "No additional form responses provided.";

/**
 * Maximum length of the formatted details block. Meta caps a
 * WhatsApp template body at 1024 characters (template components
 * reference); capping the single details parameter at the same
 * bound keeps the rendered alert inside documented limits.
 */
export const LEAD_DETAILS_MAX_LENGTH = 1024;

const TRUNCATION_SUFFIX = " … (details truncated)";

/**
 * Make any text safe to send as a WhatsApp template text
 * parameter. Meta error #132018: "Param text cannot have
 * new-line/tab characters or more than 4 consecutive spaces".
 *
 * Rules: tabs/form-feeds/vertical-tabs become spaces; every line
 * break (CRLF/CR/LF) becomes a " | " separator; runs of
 * whitespace collapse to a single space (so never more than 4
 * consecutive spaces); repeated separators from blank lines
 * collapse to one; leading/trailing separators and whitespace
 * are trimmed. All other characters — including Unicode and
 * meaningful punctuation — are preserved verbatim. Applied at
 * format time AND again at send time, so outbox snapshots
 * written before this sanitizer existed are handled without
 * rewriting the stored snapshot.
 */
export function sanitizeLeadDetailsParameter(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  s = s.replace(/[\t\f\v]/g, " ");
  s = s.replace(/\r\n|\r|\n/g, " | ");
  s = s.replace(/\s{2,}/g, " ");
  s = s.replace(/(\s*\|\s*){2,}/g, " | ");
  s = s.replace(/^\s*\|\s*/, "").replace(/\s*\|\s*$/, "");
  return s.trim();
}

/**
 * Answer keys never shown as questions, matched EXACTLY (never by
 * substring — a legitimate `company_name` question is unaffected):
 * identity fields already carried by {{1}}/{{2}} or the page
 * header, plus known Meta-internal metadata (`meta_lead_source`
 * is our own system var; `phone_number_verified` is Meta's
 * verification flag, excluded per the same display rule used in
 * `src/lib/plus-workspace/lead-info.ts`).
 */
const SUPPRESSED_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  ...META_IDENTITY_ANSWER_KEYS,
  "first_name",
  "firstname",
  "last_name",
  "lastname",
  "meta_lead_source",
  "phone_number_verified",
]);

/**
 * Human-readable fallback label from a raw field key when no
 * stored question label exists: underscores/hyphens become
 * spaces and the first letter is capitalized. Never applied to
 * stored labels — only to key-derived fallbacks.
 */
export function humanizeQuestionKey(key: string): string {
  const spaced = key.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (spaced === "") return spaced;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Workspace system column stored in flow_runs.vars — not a form answer. */
const SYSTEM_VAR_KEYS: ReadonlySet<string> = new Set(["meta_lead_source"]);

export interface LeadDetailsInput {
  /** Raw Meta field_data: Array<{ name?: unknown; values?: unknown }>. */
  fieldData?: unknown;
  /** Normalized answers map (sanitized key → value), legacy fallback. */
  answers?: Record<string, unknown> | null;
  /** Stored form questions (raw meta_lead_forms.questions shape). */
  questions?: unknown;
}

/** True iff the value exists and is non-blank. "0"/"false" pass. */
export function isUsableDetailValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some(isUsableDetailValue);
  return String(value).trim() !== "";
}

/** Flatten a raw value (scalar or multi-value array) to display text. */
function valueToDisplayText(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((v) => (v === null || v === undefined ? "" : String(v).trim()))
      .filter((v) => v !== "")
      .join(", ");
  }
  return value === null || value === undefined ? "" : String(value).trim();
}

function parseStoredQuestions(raw: unknown): StoredFormQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredFormQuestion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const options = Array.isArray(e.options)
      ? (e.options as Array<Record<string, unknown>>).map((o) => ({
          key: typeof o?.key === "string" ? o.key : null,
          value: typeof o?.value === "string" ? o.value : null,
        }))
      : [];
    out.push({
      key: typeof e.key === "string" ? e.key : null,
      label: typeof e.label === "string" ? e.label : null,
      type: typeof e.type === "string" ? e.type : null,
      options,
    });
  }
  return out;
}

interface DetailEntry {
  label: string;
  value: string;
}

/**
 * Entries from raw field_data, aligned to stored form questions by
 * index when the counts line up (Meta emits field_data in form
 * order), else resolved through the deterministic var keys.
 */
function entriesFromFieldData(
  fieldData: unknown[],
  questions: StoredFormQuestion[],
  questionKeys: string[],
  labelMap: ReturnType<typeof buildOptionLabelMap>,
  choiceKeys: ReadonlySet<string>,
): DetailEntry[] {
  const entries: DetailEntry[] = [];
  const alignedByIndex = questions.length > 0 && fieldData.length === questions.length;
  fieldData.forEach((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    const rec = row as Record<string, unknown>;
    const rawName = typeof rec.name === "string" ? rec.name : "";
    const question = alignedByIndex ? questions[index] : undefined;
    const answerKey = questionKeys[index] ?? sanitizeQuestionKey(rawName, index);
    if (SUPPRESSED_IDENTITY_KEYS.has(answerKey)) return;
    if (SUPPRESSED_IDENTITY_KEYS.has(sanitizeQuestionKey(rawName, index))) return;
    const text = valueToDisplayText(rec.values);
    if (text === "") return;
    const resolved = mapAnswerValue(labelMap.get(answerKey), text, choiceKeys.has(answerKey)) ?? text;
    if (resolved.trim() === "") return;
    const label =
      (typeof question?.label === "string" && question.label.trim() !== "" ? question.label : null) ??
      (typeof question?.key === "string" && question.key.trim() !== ""
        ? humanizeQuestionKey(question.key)
        : null) ??
      (rawName.trim() !== "" ? humanizeQuestionKey(rawName) : humanizeQuestionKey(answerKey));
    entries.push({ label: label.trim(), value: resolved.trim() });
  });
  return entries;
}

/** Entries from a normalized answers map (legacy leads). */
function entriesFromAnswers(
  answers: Record<string, unknown>,
  questions: StoredFormQuestion[],
  questionKeys: string[],
  labelMap: ReturnType<typeof buildOptionLabelMap>,
  choiceKeys: ReadonlySet<string>,
): DetailEntry[] {
  const entries: DetailEntry[] = [];
  if (questions.length > 0) {
    questions.forEach((q, index) => {
      const answerKey = questionKeys[index];
      if (SUPPRESSED_IDENTITY_KEYS.has(answerKey)) return;
      const raw =
        answers[answerKey] ??
        answers[sanitizeQuestionKey(q.key ?? q.label, index)];
      if (!isUsableDetailValue(raw)) return;
      const text = valueToDisplayText(raw);
      if (text === "") return;
      const resolved =
        mapAnswerValue(labelMap.get(answerKey), text, choiceKeys.has(answerKey)) ?? text;
      if (resolved.trim() === "") return;
      const label =
        (typeof q.label === "string" && q.label.trim() !== "" ? q.label : null) ??
        (typeof q.key === "string" && q.key.trim() !== "" ? humanizeQuestionKey(q.key) : null) ??
        humanizeQuestionKey(answerKey);
      entries.push({ label: label.trim(), value: resolved.trim() });
    });
    return entries;
  }
  for (const [key, raw] of Object.entries(answers)) {
    const trimmedKey = key.trim();
    if (trimmedKey === "" || SYSTEM_VAR_KEYS.has(trimmedKey)) continue;
    if (SUPPRESSED_IDENTITY_KEYS.has(trimmedKey.toLowerCase())) continue;
    if (!isUsableDetailValue(raw)) continue;
    const text = valueToDisplayText(raw);
    if (text === "") continue;
    // No stored label survives: fall back to a humanized form of
    // the stored key (never invented content, just readability).
    entries.push({ label: humanizeQuestionKey(trimmedKey), value: text });
  }
  return entries;
}

const EMAIL_ADDRESS_PATTERN =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * True when the text contains an email address anywhere.
 * Display-time filter for the internal lead-details page, which
 * never shows email answers (the address is usually also the
 * lead's contact identity shown elsewhere in the CRM). Stored
 * snapshots are never modified.
 */
export function containsEmailAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return EMAIL_ADDRESS_PATTERN.test(value);
}

/** One answered form question, structured for snapshot storage. */
export interface LeadDetailEntry {
  question: string;
  answer: string;
}

/**
 * Build the structured answered-question entries for one lead:
 * original labels preserved, duplicates kept in form order,
 * multi-values joined, option keys resolved, identity/internal
 * keys excluded, blank answers dropped (0/false kept). This is
 * the single derivation behind both the {{3}} text projection
 * and the JSONB snapshot the lead-details page renders.
 */
export function buildLeadDetailEntries(input: LeadDetailsInput): LeadDetailEntry[] {
  const questions = parseStoredQuestions(input.questions);
  const questionKeys = questionVarKeys(questions);
  const labelMap = buildOptionLabelMap(questions, questionKeys);
  const choiceKeys = choiceQuestionKeys(questions, questionKeys);

  let entries: DetailEntry[] = [];
  if (Array.isArray(input.fieldData) && input.fieldData.length > 0) {
    entries = entriesFromFieldData(input.fieldData, questions, questionKeys, labelMap, choiceKeys);
  }
  if (entries.length === 0 && input.answers && typeof input.answers === "object") {
    entries = entriesFromAnswers(input.answers, questions, questionKeys, labelMap, choiceKeys);
  }
  return entries.map((e) => ({ question: e.label, answer: e.value }));
}

/**
 * Project structured entries onto the single-line {{3}} text
 * form ("Label: value | Label: value", sanitized, 1024-capped).
 * Returns LEAD_DETAILS_NO_RESPONSES for an empty list. Blocks
 * longer than LEAD_DETAILS_MAX_LENGTH are truncated with a
 * clear suffix — answers are never silently dropped without
 * the salesperson being told.
 */
export function formatLeadDetailEntries(entries: LeadDetailEntry[]): string {
  if (!entries || entries.length === 0) return LEAD_DETAILS_NO_RESPONSES;
  const block = sanitizeLeadDetailsParameter(
    entries.map((e) => `${e.question}: ${e.answer}`).join("\n"),
  );
  if (block === "") return LEAD_DETAILS_NO_RESPONSES;
  if (block.length <= LEAD_DETAILS_MAX_LENGTH) return block;

  const budget = LEAD_DETAILS_MAX_LENGTH - TRUNCATION_SUFFIX.length;
  const head = block.slice(0, budget).replace(/[\s|]+$/, "");
  return head + TRUNCATION_SUFFIX;
}

/**
 * Format every answered (non-identity) form question for one lead
 * as "Label: value" pairs joined by " | " on a single line for
 * the {{3}} template variable (see sanitizeLeadDetailsParameter
 * for why no line breaks may survive).
 * Returns LEAD_DETAILS_NO_RESPONSES when nothing usable exists.
 */
export function formatLeadDetailsForNotification(input: LeadDetailsInput): string {
  return formatLeadDetailEntries(buildLeadDetailEntries(input));
}
