// Plus Workspace — shared constants (pure, no I/O)
// Spec §§18-19, 23, 29, 32-34

export const PLUS_SYSTEM_STAGES = ["in_progress", "converted", "lost"] as const;
export type PlusStage = (typeof PLUS_SYSTEM_STAGES)[number];

export const PLUS_STAGE_LABELS: Record<PlusStage, string> = {
  in_progress: "In Progress",
  converted: "Converted",
  lost: "Lost",
};

export function isPlusStage(v: unknown): v is PlusStage {
  return typeof v === "string" && (PLUS_SYSTEM_STAGES as readonly string[]).includes(v);
}

export type PlusOutcome = "not_connected" | "connected";

export function isPlusOutcome(v: unknown): v is PlusOutcome {
  return v === "not_connected" || v === "connected";
}

// §19 exact fixed reason options
export const PLUS_NOT_CONNECTED_REASONS = [
  "Did not pick",
  "Busy in another call",
  "User disconnected the call",
  "Switch Off",
  "Out of Coverage area / Network issue",
  "Call not connected / cannot be completed",
  "Other Reason",
  "Incorrect / Invalid number",
  "Incoming calls not available",
  "Number not in use / does not exist / out of service",
] as const;

export type PlusNotConnectedReason = (typeof PLUS_NOT_CONNECTED_REASONS)[number];

export function isPlusNotConnectedReason(v: unknown): v is PlusNotConnectedReason {
  return typeof v === "string" && (PLUS_NOT_CONNECTED_REASONS as readonly string[]).includes(v);
}

export const PLUS_PRIORITY_CATEGORIES = ["overdue", "due", "new", "retry"] as const;
export type PlusPriorityCategory = (typeof PLUS_PRIORITY_CATEGORIES)[number];

export function isPlusPriorityCategory(v: unknown): v is PlusPriorityCategory {
  return typeof v === "string" && (PLUS_PRIORITY_CATEGORIES as readonly string[]).includes(v);
}

export const DEFAULT_PLUS_PRIORITY: PlusPriorityCategory[] = ["overdue", "due", "new", "retry"];

export function normalizePlusPriority(v: unknown): PlusPriorityCategory[] {
  if (!Array.isArray(v)) return [...DEFAULT_PLUS_PRIORITY];
  const seen = new Set<string>();
  const out: PlusPriorityCategory[] = [];
  for (const e of v) {
    if (isPlusPriorityCategory(e) && !seen.has(e)) {
      seen.add(e);
      out.push(e);
    }
  }
  for (const d of DEFAULT_PLUS_PRIORITY) if (!seen.has(d)) out.push(d);
  return out;
}

export interface PlusFollowupRules {
  in_progress_required: boolean;
  converted_required: boolean;
  lost_required: boolean;
}

export const DEFAULT_PLUS_FOLLOWUP_RULES: PlusFollowupRules = {
  in_progress_required: true,
  converted_required: false,
  lost_required: false,
};

export function normalizePlusFollowupRules(v: unknown): PlusFollowupRules {
  const o = (v ?? {}) as Record<string, unknown>;
  return {
    in_progress_required: o.in_progress_required !== false,
    converted_required: o.converted_required === true,
    lost_required: o.lost_required === true,
  };
}

export function isFollowupRequiredForStage(stage: PlusStage, rules: PlusFollowupRules): boolean {
  if (stage === "in_progress") return rules.in_progress_required;
  if (stage === "converted") return rules.converted_required;
  return rules.lost_required;
}

export interface PlusHistoricalEligibility {
  flow_ids: string[] | null;
  since: string | null;
  include_all: boolean;
  auto_future: boolean;
}

export function normalizePlusEligibility(v: unknown): PlusHistoricalEligibility {
  const o = ((v ?? {}) as Record<string, unknown>);
  const flowIds = Array.isArray(o.flow_ids)
    ? (o.flow_ids.filter((x) => typeof x === "string") as string[])
    : null;
  const since = typeof o.since === "string" && o.since.trim() !== "" ? o.since : null;
  return {
    flow_ids: flowIds && flowIds.length > 0 ? flowIds : null,
    since,
    include_all: o.include_all === true,
    auto_future: o.auto_future !== false,
  };
}

// Dynamic form field types §29
export const PLUS_FIELD_TYPES = [
  "short_text",
  "long_text",
  "number",
  "currency",
  "dropdown",
  "radio",
  "checkbox",
  "yes_no",
  "date",
  "datetime",
] as const;

export type PlusFieldType = (typeof PLUS_FIELD_TYPES)[number];

export function isPlusFieldType(v: unknown): v is PlusFieldType {
  return typeof v === "string" && (PLUS_FIELD_TYPES as readonly string[]).includes(v);
}

export const PLUS_FIELD_TYPE_LABELS: Record<PlusFieldType, string> = {
  short_text: "Short Text",
  long_text: "Long Text",
  number: "Number",
  currency: "Currency",
  dropdown: "Dropdown",
  radio: "Single Selection",
  checkbox: "Multiple Selection",
  yes_no: "Yes / No",
  date: "Date",
  datetime: "Date & Time",
};
