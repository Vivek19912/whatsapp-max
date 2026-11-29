// ============================================================
// Meta Leads Export — Workspace-matching dropdown options.
//
// Excel data-validation lists for genuinely selectable Workspace
// columns (single_select fields + the dynamic Assigned-To roster).
// Form Answers, free text, phone, names, dates, and numbers never
// receive dropdowns.
//
// Option-source strategy (never invented, never merged):
//   - Assigned To: the account roster display names (same source as
//     Settings → Team Members / GET /api/account/members) with the
//     structural "Unassigned" first — mirroring buildAssigneeOptions
//     minus the UI-only Clear entry. Raw UUIDs never appear.
//   - Single-select fields: the field's own STORED options
//     (workspace_fields.options), exactly what CustomCell offers.
//     Lead Quality prepends its canonical "Lead" default when the
//     stored set predates it (same rule as CustomCell).
//   - Shared system columns (Type / Stage / Call Status) in the All
//     view resolve PER ROW from each row's originating flow stored
//     options, falling back to the canonical business specs when a
//     flow lacks the field row. Identical lists dedupe to one helper
//     range, so the normal case is a single shared list equal to the
//     canonical options; a customized flow keeps its own list per
//     row instead of being silently merged.
//   - Union single-select columns (e.g. Follow-Up Status): per row
//     from the matching flow field; cells whose flow has no such
//     field get no validation.
//   - Tenant isolation: every option set comes from the export's
//     already-authorized scope (visible flows only) plus the
//     account-scoped roster the caller may already read via
//     GET /api/account/members. Nothing from unauthorized flows.
// ============================================================

import {
  ASSIGNED_TO_UNASSIGNED,
  assigneeDisplayName,
  type AssigneeMember,
} from '@/lib/flows/workspace-assignee';
import { isLeadQualityField } from '@/lib/flows/workspace-defaults';
import { LEAD_QUALITY_DEFAULT_VALUE } from '@/lib/meta-crm/lead-quality';
import { ALL_META_BUSINESS_SPECS } from '@/lib/workspace/all-meta-leads';

/** Hidden helper worksheet holding validation lists (never user-visible). */
export const EXPORT_LISTS_SHEET_NAME = '_Lists';

export interface StoredExportFieldDef {
  /** Field id (unused for options; kept for call-site convenience). */
  id?: string;
  name: string;
  field_type: string;
  options?: readonly string[] | null;
}

/**
 * Normalized dropdown options: trimmed, non-empty, order-preserving
 * dedupe. Pure — used for stored options and roster names alike.
 */
export function normalizeDropdownOptions(
  raw: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw ?? []) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (t === '' || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Workspace dropdown options for one stored field definition,
 * mirroring exactly what CustomCell offers (minus UI chrome).
 * Returns null when the field is not genuinely selectable:
 * only single_select fields qualify — text, dates, checkboxes,
 * multi_select (multi-pick has no single-list Excel equivalent),
 * and the dynamic Assigned-To column (roster-driven, handled
 * separately) are excluded. Lead Quality prepends its canonical
 * default when the stored set predates it.
 */
export function workspaceFieldDropdownOptions(
  field: StoredExportFieldDef
): string[] | null {
  if (field.field_type !== 'single_select') return null;
  const stored = normalizeDropdownOptions(field.options);
  if (
    isLeadQualityField(field) &&
    !stored.some((o) => o === LEAD_QUALITY_DEFAULT_VALUE)
  ) {
    return [LEAD_QUALITY_DEFAULT_VALUE, ...stored];
  }
  return stored.length > 0 ? stored : null;
}

/**
 * Assigned-To dropdown: structural "Unassigned" first, then the
 * account roster display names in roster order (same order as
 * GET /api/account/members). UUIDs never appear; duplicates
 * collapse; the UI-only Clear sentinel is not a value.
 */
export function assigneeDropdownOptions(
  roster: readonly AssigneeMember[]
): string[] {
  const names = normalizeDropdownOptions(
    roster.map((m) => assigneeDisplayName(m))
  );
  return [
    ASSIGNED_TO_UNASSIGNED,
    ...names.filter((n) => n !== ASSIGNED_TO_UNASSIGNED),
  ];
}

/**
 * Canonical fallback options for a dedicated All-view business key
 * (type / stage / callStatus) when the originating flow has no
 * stored field row — the same specs the All view falls back to.
 * Returns null for keys without a canonical option set.
 */
export function canonicalBusinessOptions(
  key: 'type' | 'stage' | 'callStatus'
): string[] | null {
  const spec = ALL_META_BUSINESS_SPECS.find((s) => s.key === key);
  if (!spec) return null;
  const out = normalizeDropdownOptions(spec.options);
  return out.length > 0 ? out : null;
}

/** Stored field-name identity for one dedicated business key. */
export function businessFieldNames(
  key: 'type' | 'stage' | 'callStatus'
): string[] {
  const spec = ALL_META_BUSINESS_SPECS.find((s) => s.key === key);
  return spec ? [spec.name] : [];
}
