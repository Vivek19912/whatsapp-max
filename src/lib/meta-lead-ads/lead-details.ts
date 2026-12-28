// ============================================================
// Meta Lead Ads — formatted lead details for WhatsApp alerts.
//
// Builds the single {{3}} template-variable block carrying every
// ANSWERED Instant Form question for one lead: "Label: value"
// lines, one per question, in form order. Pure and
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

const TRUNCATION_SUFFIX = "\n… (details truncated)";

/** Answer keys never repeated in the block (name/phone ride {{1}}/{{2}}). */
const SUPPRESSED_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  ...META_IDENTITY_ANSWER_KEYS,
  "first_name",
  "firstname",
  "last_name",
  "lastname",
]);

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
      (typeof question?.key === "string" && question.key.trim() !== "" ? question.key : null) ??
      (rawName.trim() !== "" ? rawName : answerKey);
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
        (typeof q.key === "string" && q.key.trim() !== "" ? q.key : null) ??
        answerKey;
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
    // Never invent a label: the stored key itself is the fallback.
    entries.push({ label: trimmedKey, value: text });
  }
  return entries;
}

/**
 * Format every answered (non-identity) form question for one lead
 * as "Label: value" lines for the {{3}} template variable.
 * Returns LEAD_DETAILS_NO_RESPONSES when nothing usable exists.
 * Blocks longer than LEAD_DETAILS_MAX_LENGTH are truncated at a
 * line boundary with a clear suffix — answers are never silently
 * dropped without the salesperson being told.
 */
export function formatLeadDetailsForNotification(input: LeadDetailsInput): string {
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
  if (entries.length === 0) return LEAD_DETAILS_NO_RESPONSES;

  const block = entries.map((e) => `${e.label}: ${e.value}`).join("\n");
  if (block.length <= LEAD_DETAILS_MAX_LENGTH) return block;

  const budget = LEAD_DETAILS_MAX_LENGTH - TRUNCATION_SUFFIX.length;
  const cut = block.slice(0, budget);
  const lastNewline = cut.lastIndexOf("\n");
  const head = (lastNewline > 0 ? cut.slice(0, lastNewline) : cut).trimEnd();
  return head + TRUNCATION_SUFFIX;
}
