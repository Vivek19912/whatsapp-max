// ============================================================
// Per-table Lead Assignment — configuration persistence.
//
// One config row per (account, flow) covers BOTH Meta Lead Ads
// tables and Flow tables uniformly: every Meta table is backed by
// a virtual flow row (flows.meta_form_id), so flows.id is the
// single table identity. Every query below carries the caller's
// account_id AND flow_id — one table's settings can never leak
// into or overwrite another table's.
//
// Saving a config never touches historical leads: algorithm state
// (cursor/weights) is preserved, ownership cells are never
// rewritten here, and only future arrivals use the new settings.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { salespersonKeyFor } from "@/lib/meta-lead-whatsapp/assignee-sequences";

import {
  ASSIGNMENT_TIMEZONE,
  AssignmentValidationError,
  validatePauseInput,
  validateTableConfig,
  type PauseInput,
  type TableConfigInput,
  type ValidPause,
  type ValidTableConfig,
} from "./table-validation";

export interface TableFlowRef {
  flowId: string;
  kind: "meta_lead_ads" | "whatsapp_flow";
  /** Meta form db id (meta_lead_forms.id) for Meta tables, else null. */
  formDbId: string | null;
}

export interface TableAssigneeRow {
  id: string;
  config_id: string;
  user_id: string | null;
  display_name: string;
  email: string | null;
  phone: string | null;
  /**
   * Extra WhatsApp notification recipients, each with its own
   * template ({ phone, template_name, template_language }[]).
   * Empty = legacy single-number behavior. Stored as JSONB;
   * validated by validateWhatsappNumbers on every save.
   */
  whatsapp_numbers: Array<{
    phone: string;
    template_name: string | null;
    template_language: string;
  }>;
  position: number;
  weight: number;
  is_active: boolean;
  paused_until: string | null;
  pause_reason: string | null;
  pause_scope: "table" | "account";
  notify_email: boolean;
  notify_whatsapp: boolean;
}

export interface TableConfigDetail {
  id: string;
  account_id: string;
  flow_id: string;
  kind: TableFlowRef["kind"];
  form_db_id: string | null;
  enabled: boolean;
  mode: "round_robin" | "percentage";
  timezone: string;
  whatsapp_template_name: string | null;
  whatsapp_template_language: string;
  /** Opt-in: append answered form questions via template {{3}}. */
  include_complete_lead_details: boolean;
  assignees: TableAssigneeRow[];
}

export interface AvailabilityView extends TableAssigneeRow {
  /** True when the assignee can receive a new lead right now. */
  available: boolean;
  /** Machine reason when unavailable (paused/active/roster/holiday). */
  unavailable_reason: "active" | "paused" | "ineligible-member" | "holiday" | null;
  /** Human status line in the config's timezone. */
  status_label: string;
}

/**
 * Resolve the caller's table: same account, any flow kind. Flow
 * tables and Meta tables share this path — the kind only decides
 * which engine features apply downstream (Meta tables keep the
 * Sheets coupling out of this module entirely). Null when the
 * flow is missing, foreign, or archived away.
 */
export async function resolveTableFlow(
  db: SupabaseClient,
  accountId: string,
  flowId: string,
): Promise<TableFlowRef | null> {
  const { data, error } = await db
    .from("flows")
    .select("id, kind, meta_form_id")
    .eq("id", flowId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    id: string;
    kind: string | null;
    meta_form_id: string | null;
  } | null;
  if (!row) return null;
  if (row.kind === "meta_lead_ads") {
    if (!row.meta_form_id) return null;
    return { flowId: row.id, kind: "meta_lead_ads", formDbId: row.meta_form_id };
  }
  if (row.kind === "whatsapp_flow") {
    return { flowId: row.id, kind: "whatsapp_flow", formDbId: null };
  }
  return null;
}

function toAssigneeRow(raw: Record<string, unknown>): TableAssigneeRow {
  return {
    id: raw.id as string,
    config_id: raw.config_id as string,
    user_id: (raw.user_id as string | null) ?? null,
    display_name: raw.display_name as string,
    email: (raw.email as string | null) ?? null,
    phone: (raw.phone as string | null) ?? null,
    whatsapp_numbers: normalizeWhatsappNumbers(raw.whatsapp_numbers),
    position: typeof raw.position === "number" ? raw.position : 0,
    weight: typeof raw.weight === "number" ? raw.weight : 0,
    is_active: raw.is_active !== false,
    paused_until: (raw.paused_until as string | null) ?? null,
    pause_reason: (raw.pause_reason as string | null) ?? null,
    pause_scope:
      raw.pause_scope === "account" ? "account" : "table",
    // Notification channels are strictly opt-in: a missing or
    // undefined preference defaults to OFF (never auto-enabled by a
    // roster email). Only an explicitly saved `true` turns a channel
    // on, and that saved `true` is preserved on every read.
    notify_email: raw.notify_email === true,
    notify_whatsapp: raw.notify_whatsapp === true,
  };
}

/**
 * Normalize the stored whatsapp_numbers JSONB (legacy rows predate
 * the column and read as null/undefined). Malformed entries are
 * dropped rather than crashing the read — saves always rewrite
 * validated data.
 */
function normalizeWhatsappNumbers(
  value: unknown,
): TableAssigneeRow["whatsapp_numbers"] {
  if (!Array.isArray(value)) return [];
  const out: TableAssigneeRow["whatsapp_numbers"] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as {
      phone?: unknown;
      template_name?: unknown;
      template_language?: unknown;
    };
    if (typeof rec.phone !== "string" || rec.phone.trim() === "") continue;
    out.push({
      phone: rec.phone,
      template_name:
        typeof rec.template_name === "string" && rec.template_name.trim() !== ""
          ? rec.template_name
          : null,
      template_language:
        typeof rec.template_language === "string" && rec.template_language.trim() !== ""
          ? rec.template_language
          : "en_US",
    });
  }
  return out;
}

/**
 * Best-effort roster restore after a failed wholesale replace:
 * clears whatever the failed save left behind and re-inserts the
 * snapshot (original ids included, so pause windows and positions
 * survive). Never throws — callers must surface the ORIGINAL save
 * failure, and nothing logged here carries contact data.
 */
async function restoreAssigneeRows(
  db: SupabaseClient,
  configId: string,
  rows: TableAssigneeRow[],
): Promise<void> {
  try {
    const { error: clearErr } = await db
      .from("lead_assignment_table_assignees")
      .delete()
      .eq("config_id", configId);
    if (clearErr) throw clearErr;
    if (rows.length === 0) return;
    const { error: insertErr } = await db
      .from("lead_assignment_table_assignees")
      .insert(
        rows.map((a) => ({
          id: a.id,
          config_id: a.config_id,
          user_id: a.user_id,
          display_name: a.display_name,
          email: a.email,
          phone: a.phone,
          whatsapp_numbers: a.whatsapp_numbers,
          position: a.position,
          weight: a.weight,
          is_active: a.is_active,
          paused_until: a.paused_until,
          pause_reason: a.pause_reason,
          pause_scope: a.pause_scope,
          notify_email: a.notify_email,
          notify_whatsapp: a.notify_whatsapp,
        })),
      );
    if (insertErr) throw insertErr;
  } catch (restoreErr) {
    console.error("[lead-assignment] roster restore failed after a partial save:", restoreErr);
  }
}

/** Load one table's saved config with assignees in position order. */
export async function getTableConfig(
  db: SupabaseClient,
  accountId: string,
  flowId: string,
): Promise<TableConfigDetail | null> {
  const flow = await resolveTableFlow(db, accountId, flowId);
  if (!flow) return null;
  const { data: config, error } = await db
    .from("lead_assignment_table_configs")
    .select(
      "id, account_id, flow_id, enabled, mode, timezone, whatsapp_template_name, whatsapp_template_language, include_complete_lead_details",
    )
    .eq("account_id", accountId)
    .eq("flow_id", flowId)
    .maybeSingle();
  if (error) throw error;
  if (!config) return null;
  const row = config as Record<string, unknown>;
  const { data: assignees, error: assigneeErr } = await db
    .from("lead_assignment_table_assignees")
    .select(
      "id, config_id, user_id, display_name, email, phone, whatsapp_numbers, position, weight, is_active, paused_until, pause_reason, pause_scope, notify_email, notify_whatsapp",
    )
    .eq("config_id", row.id as string)
    .order("position", { ascending: true });
  if (assigneeErr) throw assigneeErr;
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    flow_id: row.flow_id as string,
    kind: flow.kind,
    form_db_id: flow.formDbId,
    enabled: (row.enabled as boolean) === true,
    mode: (row.mode as string) === "percentage" ? "percentage" : "round_robin",
    // India-only: legacy per-table zones normalize to IST on read.
    // `paused_until` values are absolute UTC instants, so this never
    // extends or shortens an active pause — the stored row is left
    // untouched (no migration) and rewritten to IST on next save.
    timezone: ASSIGNMENT_TIMEZONE,
    whatsapp_template_name: (row.whatsapp_template_name as string | null) ?? null,
    whatsapp_template_language:
      (row.whatsapp_template_language as string) || "en_US",
    // Strict opt-in: pre-migration rows (column absent/null) read OFF.
    include_complete_lead_details: row.include_complete_lead_details === true,
    assignees: ((assignees ?? []) as Record<string, unknown>[]).map(toAssigneeRow),
  };
}

/**
 * Create or replace one table's assignment settings. Assignees are
 * reconciled in place (matched by stable salesperson identity) so
 * pause windows survive unrelated saves: matched rows are UPDATED
 * on every column EXCEPT the pause columns, removed members are
 * deleted (their table pauses go with the row), and new members
 * start unpaused. The PUT payload carries no pause fields — pauses
 * live exclusively behind the pause endpoint — so this path never
 * writes (and can never clear or resurrect) pause data. Only this
 * table's rows are touched (all statements are scoped to the
 * config id); algorithm state, historical leads, and events are
 * preserved. On any write failure the snapshotted roster is
 * restored best-effort and the original error rethrown.
 */
export async function saveTableConfig(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    input: TableConfigInput;
  },
): Promise<TableConfigDetail> {
  const flow = await resolveTableFlow(db, args.accountId, args.flowId);
  if (!flow) {
    const err = new Error("Table not found.") as Error & { status: number };
    err.status = 404;
    throw err;
  }
  const valid: ValidTableConfig = validateTableConfig(args.input);

  // Internal links must be live members of THIS account (roster =
  // Settings → Team Members). External-only rows need no roster
  // check — they are notifications-only by construction.
  const linkedIds = valid.assignees
    .map((a) => a.user_id)
    .filter((id): id is string => typeof id === "string");
  if (linkedIds.length > 0) {
    const { data: roster, error: rosterErr } = await db
      .from("profiles")
      .select("user_id")
      .eq("account_id", args.accountId)
      .in("user_id", linkedIds);
    if (rosterErr) throw rosterErr;
    const found = new Set(
      ((roster ?? []) as Array<{ user_id: string }>).map((p) => p.user_id),
    );
    const missing = linkedIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new AssignmentValidationError(
        "One or more linked team members are not in this company.",
      );
    }
  }

  const { data: config, error } = await db
    .from("lead_assignment_table_configs")
    .upsert(
      {
        account_id: args.accountId,
        flow_id: args.flowId,
        enabled: valid.enabled,
        mode: valid.mode,
        timezone: valid.timezone,
        whatsapp_template_name: valid.whatsapp_template_name,
        whatsapp_template_language: valid.whatsapp_template_language,
        include_complete_lead_details: valid.include_complete_lead_details,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "account_id,flow_id" },
    )
    .select("id")
    .single();
  if (error) throw error;
  const configId = (config as { id: string }).id;

  // Snapshot the current roster BEFORE the wholesale replace so a
  // failed insert can restore it instead of leaving a partial (or
  // empty) deletion behind. Single-statement inserts are atomic, so
  // the only partial window is delete-succeeded + insert-failed.
  let previousAssignees: TableAssigneeRow[] = [];
  let snapshotOk = false;
  try {
    const { data: prevRows, error: prevErr } = await db
      .from("lead_assignment_table_assignees")
      .select(
        "id, config_id, user_id, display_name, email, phone, whatsapp_numbers, position, weight, is_active, paused_until, pause_reason, pause_scope, notify_email, notify_whatsapp",
      )
      .eq("config_id", configId);
    if (prevErr) throw prevErr;
    previousAssignees = ((prevRows ?? []) as Record<string, unknown>[]).map(toAssigneeRow);
    snapshotOk = true;
  } catch {
    previousAssignees = [];
    snapshotOk = false;
  }

  // Without a snapshot there is nothing to match against or
  // restore: fall back to the historical wholesale replace (pause
  // windows cannot be preserved, but the save itself proceeds).
  if (!snapshotOk) {
    const { error: deleteErr } = await db
      .from("lead_assignment_table_assignees")
      .delete()
      .eq("config_id", configId);
    if (deleteErr) throw deleteErr;
    if (valid.assignees.length > 0) {
      const { error: insertErr } = await db
        .from("lead_assignment_table_assignees")
        .insert(
          valid.assignees.map((a, index) => ({
            config_id: configId,
            user_id: a.user_id,
            display_name: a.display_name,
            email: a.email,
            phone: a.phone,
            whatsapp_numbers: a.whatsapp_numbers,
            position: index,
            weight: valid.mode === "percentage" ? a.weight : 0,
            is_active: a.is_active,
            paused_until: null,
            pause_reason: null,
            pause_scope: "table" as const,
            notify_email: a.notify_email,
            notify_whatsapp: a.notify_whatsapp,
          })),
        );
      if (insertErr) throw insertErr;
    }
  } else {
  // Match incoming assignees to existing rows by the same stable
  // salesperson identity the engine uses (linked user_id, else
  // lowercased email, else phone digits). Each existing row is
  // consumed at most once; unmatched newcomers insert fresh.
  const matchedPrevIds = new Set<string>();
  const matched: Array<{ prevId: string; index: number }> = [];
  const fresh: number[] = [];
  valid.assignees.forEach((a, index) => {
    const key = salespersonKeyFor({
      user_id: a.user_id,
      email: a.email,
      phone: a.phone,
    });
    const prev = previousAssignees.find(
      (p) =>
        !matchedPrevIds.has(p.id) &&
        salespersonKeyFor({ user_id: p.user_id, email: p.email, phone: p.phone }) === key,
    );
    if (key !== null && prev) {
      matchedPrevIds.add(prev.id);
      matched.push({ prevId: prev.id, index });
    } else {
      fresh.push(index);
    }
  });
  const removedIds = previousAssignees
    .map((a) => a.id)
    .filter((id) => !matchedPrevIds.has(id));

  const nonPauseColumns = (index: number) => {
    const a = valid.assignees[index]!;
    return {
      config_id: configId,
      user_id: a.user_id,
      display_name: a.display_name,
      email: a.email,
      phone: a.phone,
      whatsapp_numbers: a.whatsapp_numbers,
      position: index,
      weight: valid.mode === "percentage" ? a.weight : 0,
      is_active: a.is_active,
      notify_email: a.notify_email,
      notify_whatsapp: a.notify_whatsapp,
    };
  };
  try {
    // Matched rows keep their id AND their untouched pause columns
    // (paused_until / pause_reason / pause_scope are never written
    // here), so a concurrent pause or resume lands on the same row
    // and neither operation can clobber the other.
    for (const m of matched) {
      const { error } = await db
        .from("lead_assignment_table_assignees")
        .update(nonPauseColumns(m.index))
        .eq("id", m.prevId)
        .eq("config_id", configId);
      if (error) throw error;
    }
    // Removed members lose their table-specific pause rows with the row.
    for (const id of removedIds) {
      const { error } = await db
        .from("lead_assignment_table_assignees")
        .delete()
        .eq("id", id)
        .eq("config_id", configId);
      if (error) throw error;
    }
    // Newcomers start with no pause window — never inherited.
    if (fresh.length > 0) {
      const { error } = await db.from("lead_assignment_table_assignees").insert(
        fresh.map((index) => ({
          ...nonPauseColumns(index),
          paused_until: null,
          pause_reason: null,
          pause_scope: "table" as const,
        })),
      );
      if (error) throw error;
    }
  } catch (err) {
    // Best-effort restore of the snapshotted roster (pauses
    // included), never masking the original failure.
    await restoreAssigneeRows(db, configId, previousAssignees);
    throw err;
  }
  }
  // Lazily ensure the algorithm state row exists so the first
  // assignment never pays for a racy init (insert is unique-keyed;
  // a concurrent saver wins and we simply proceed).
  await db.from("lead_assignment_table_config_state").upsert(
    { config_id: configId },
    { onConflict: "config_id" },
  );

  const detail = await getTableConfig(db, args.accountId, args.flowId);
  if (!detail) throw new Error("Assignment settings could not be reloaded after saving.");
  return detail;
}

/**
 * Flip only this table's activation flag. Assignees, mode,
 * templates, and algorithm state are never touched — pausing or
 * resuming can never overwrite unsaved distribution settings.
 * Only future arrivals are affected; existing lead owners are
 * never rewritten here.
 */
export async function setTableConfigEnabled(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    enabled: boolean;
  },
): Promise<TableConfigDetail> {
  const flow = await resolveTableFlow(db, args.accountId, args.flowId);
  if (!flow) {
    const err = new Error("Table not found.") as Error & { status: number };
    err.status = 404;
    throw err;
  }
  const { error } = await db
    .from("lead_assignment_table_configs")
    .update({
      enabled: args.enabled,
      updated_at: new Date().toISOString(),
    })
    .eq("account_id", args.accountId)
    .eq("flow_id", args.flowId);
  if (error) throw error;
  const detail = await getTableConfig(db, args.accountId, args.flowId);
  if (!detail) {
    const err = new Error("No assignment configuration yet.") as Error & {
      status: number;
    };
    err.status = 404;
    throw err;
  }
  return detail;
}

/**
 * Pause or resume one assignee of THIS table. The assignee id is
 * resolved strictly under this table's config — a guessed id from
 * another table (or tenant) resolves to 404. Resuming clears the
 * window immediately; pausing with scope "account" blocks the same
 * person/contact on every table of the account (default "table"
 * affects only this table).
 */
export async function pauseTableAssignee(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    assigneeId: string;
    input: PauseInput;
  },
): Promise<TableAssigneeRow> {
  const detail = await getTableConfig(db, args.accountId, args.flowId);
  if (!detail) {
    const err = new Error("Table not found.") as Error & { status: number };
    err.status = 404;
    throw err;
  }
  const target = detail.assignees.find((a) => a.id === args.assigneeId);
  if (!target) {
    const err = new Error("Assignee not found.") as Error & { status: number };
    err.status = 404;
    throw err;
  }
  // India-only: the validator enforces IST regardless of any
  // supplied zone, and `detail.timezone` above is already IST, so
  // "today" always ends at IST midnight. Stored `paused_until`
  // instants are absolute — pausing never rewrites history.
  const effective: ValidPause = validatePauseInput(args.input);
  const { data, error } = await db
    .from("lead_assignment_table_assignees")
    .update({
      paused_until: effective.paused_until,
      pause_reason: effective.reason,
      pause_scope: effective.scope,
      updated_at: new Date().toISOString(),
    })
    .eq("id", target.id)
    .eq("config_id", detail.id)
    .select(
      "id, config_id, user_id, display_name, email, phone, whatsapp_numbers, position, weight, is_active, paused_until, pause_reason, pause_scope, notify_email, notify_whatsapp",
    )
    .single();
  if (error) throw error;
  return toAssigneeRow(data as Record<string, unknown>);
}
