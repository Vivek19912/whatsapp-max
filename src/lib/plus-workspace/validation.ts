// Plus Workspace — disposition + form validation (pure)
// Spec §§28-30, 33-34, 40

import { isPlusStage, isPlusOutcome, isPlusNotConnectedReason, type PlusStage } from "./constants";
import { isFollowupRequiredForStage, type PlusFollowupRules } from "./constants";

export interface PlusFieldDef {
  field_key: string;
  label: string;
  field_type: string;
  required: boolean;
  options?: string[] | null;
  visibility?: { field?: string; equals?: string } | null;
}

export function validatePlusFieldValue(
  field: PlusFieldDef,
  value: unknown,
  allValues: Record<string, unknown>
): string | null {
  // visibility: hidden fields are not validated and must not persist
  if (field.visibility?.field) {
    const depVal = allValues[field.visibility.field];
    if (String(depVal ?? "") !== String(field.visibility.equals ?? "")) {
      return null; // hidden → skip
    }
  }
  const empty =
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0);
  if (empty) {
    if (field.required) return `${field.label} is required.`;
    return null;
  }
  switch (field.field_type) {
    case "short_text":
    case "long_text": {
      if (typeof value !== "string") return `${field.label} must be text.`;
      if (value.trim() === "") return field.required ? `${field.label} is required.` : null;
      if (value.length > 2000) return `${field.label} must be 2000 characters or fewer.`;
      return null;
    }
    case "number":
    case "currency": {
      const n = typeof value === "number" ? value : Number(String(value).trim());
      if (!Number.isFinite(n)) return `${field.label} must be a valid number.`;
      return null;
    }
    case "dropdown":
    case "radio": {
      if (typeof value !== "string") return `${field.label} must be a selection.`;
      if (field.options && !field.options.includes(value.trim())) return `${field.label} has an invalid option.`;
      return null;
    }
    case "checkbox": {
      const arr = Array.isArray(value) ? value : [value];
      const opts = field.options ?? [];
      for (const v of arr) {
        if (typeof v !== "string" || !opts.includes(v.trim())) return `${field.label} has an invalid option.`;
      }
      return null;
    }
    case "yes_no": {
      if (value !== "Yes" && value !== "No" && value !== true && value !== false && value !== "true" && value !== "false")
        return `${field.label} must be Yes or No.`;
      return null;
    }
    case "date": {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return `${field.label} must be a valid date.`;
      return null;
    }
    case "datetime": {
      if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return `${field.label} must be a valid date and time.`;
      return null;
    }
    default:
      return `Unsupported field type: ${field.field_type}.`;
  }
}

export interface PlusDispositionInput {
  outcome: unknown;
  reason?: unknown;
  other_reason?: unknown;
  stage?: unknown;
  followup_at?: unknown;
  answers?: unknown;
  fields?: PlusFieldDef[];
  rules?: PlusFollowupRules;
}

export function validatePlusDisposition(input: PlusDispositionInput): { ok: true; stage: PlusStage; followupAt: string | null } | { ok: false; error: string } {
  if (!isPlusOutcome(input.outcome)) return { ok: false, error: "Select whether the call was connected." };
  if (!isPlusStage(input.stage)) return { ok: false, error: "Select a valid stage." };
  const stage = input.stage;
  const rules = input.rules ?? { in_progress_required: true, converted_required: false, lost_required: false };
  const required = isFollowupRequiredForStage(stage, rules);

  let followupAt: string | null = null;
  if (typeof input.followup_at === "string" && input.followup_at.trim() !== "") {
    const ms = Date.parse(input.followup_at);
    if (Number.isNaN(ms)) return { ok: false, error: "Follow-up must be a valid date and time." };
    followupAt = new Date(ms).toISOString();
    if (ms < Date.now() - 60_000) return { ok: false, error: "Follow-up cannot be in the past." };
  }
  if (required && !followupAt) return { ok: false, error: "A follow-up is required while this lead is In Progress." };

  if (input.outcome === "not_connected") {
    if (!isPlusNotConnectedReason(input.reason)) return { ok: false, error: "Select a reason for Not Connected." };
    if (input.reason === "Other Reason") {
      if (typeof input.other_reason !== "string" || input.other_reason.trim() === "")
        return { ok: false, error: "Enter the reason why the call was not connected." };
    }
  } else {
    const fields = input.fields ?? [];
    const answers = ((input.answers ?? {}) as Record<string, unknown>);
    for (const f of fields) {
      // hidden required fields must not block
      if (f.visibility?.field) {
        const depVal = answers[f.visibility.field];
        if (String(depVal ?? "") !== String(f.visibility.equals ?? "")) continue;
      }
      const err = validatePlusFieldValue(f, answers[f.field_key], answers);
      if (err) return { ok: false, error: err };
    }
  }
  return { ok: true, stage, followupAt };
}
