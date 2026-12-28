import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import { canManageReminder } from "@/lib/followups/ownership";
import {
  META_LEAD_PHONE_CODE,
  META_LEAD_PHONE_ERROR,
  isMetaLeadPhoneNumber,
} from "@/lib/followups/meta-lead-phone-guard";
import {
  freshRecipientDeliveries,
  mergeRecipientDeliveries,
  normalizeAgentWhatsappNumber,
  normalizeRecipientPhones,
  parseRecipientDeliveries,
  parseRecipientPhones,
  recipientListsEqual,
  validateFollowupInput,
  type RecipientDelivery,
} from "@/lib/followups/types";
import {
  buildWorkspaceFollowupMessage,
  isWorkspaceFollowupFieldName,
  resolveRecipientUpdate,
  WORKSPACE_FOLLOWUP_SOURCE_KIND,
} from "@/lib/followups/workspace-link";
import { isRunOwnedByUser } from "@/lib/flows/workspace-ownership";

/**
 * POST /api/flows/[id]/followup-reminder — create or update the ONE
 * reminder linked to a lead's Workspace "Next Follow-up Date &
 * Time" cell. Agent+.
 *
 * META LEAD ADS TABLES ONLY: the flow must be kind
 * 'meta_lead_ads' (Flow Tables get a 404, exactly like the other
 * Meta-only Workspace endpoints). Everything else reuses the
 * existing whatsapp_followups system — same table, same
 * scheduled/failed/cancelled lifecycle, same scheduler and
 * delivery (which sends to the creator's WhatsApp number, never
 * to the lead).
 *
 * Idempotent per lead AND creator: each member has at most one open
 * linked reminder for a lead (scheduled, or a failed one being
 * re-armed), updated in place. A newly assigned salesperson may
 * create their own reminder without taking over, editing, or
 * cancelling a previous owner's reminder. Sent/cancelled history is
 * never rewritten. A unique-violation race between two concurrent
 * inserts falls back to updating the winner's row.
 *
 * Per-reminder recipient: an optional `recipient_phone` body field
 * overrides the destination for THIS reminder only (validated with
 * the same rules as Settings; never the lead's number). The row is
 * marked `recipient_custom` only when the override differs from the
 * creator's current Settings number, so unchanged defaults keep
 * following Settings changes while explicit choices stick.
 */

interface LinkRow {
  id: string;
  status: string;
  created_by: string | null;
  recipient_phone: string | null;
  recipient_phones: string[] | null;
  recipient_deliveries: RecipientDelivery[] | null;
  recipient_custom: boolean;
}

async function loadFlow(
  supabase: SupabaseClient,
  accountId: string,
  flowId: string,
) {
  const { data, error } = await supabase
    .from("flows")
    .select("id, account_id, kind")
    .eq("id", flowId)
    .maybeSingle();
  if (error) throw error;
  const flow = data as {
    id: string;
    account_id: string;
    kind: string | null;
  } | null;
  if (!flow || flow.account_id !== accountId) return null;
  return flow;
}

async function loadRun(
  supabase: SupabaseClient,
  accountId: string,
  flowId: string,
  runId: string,
) {
  const { data, error } = await supabase
    .from("flow_runs")
    .select("id, account_id, flow_id")
    .eq("id", runId)
    .maybeSingle();
  if (error) throw error;
  const run = data as {
    id: string;
    account_id: string;
    flow_id: string;
  } | null;
  if (!run || run.account_id !== accountId || run.flow_id !== flowId) {
    return null;
  }
  return run;
}

/** The canonical follow-up column for this Meta table, if present. */
async function loadFollowupField(
  supabase: SupabaseClient,
  accountId: string,
  flowId: string,
) {
  const { data, error } = await supabase
    .from("workspace_fields")
    .select("id, name, field_type")
    .eq("account_id", accountId)
    .eq("flow_id", flowId);
  if (error) throw error;
  const fields = (data ?? []) as Array<{
    id: string;
    name: string;
    field_type: string;
  }>;
  return (
    fields.find(
      (f) =>
        f.field_type === "datetime" && isWorkspaceFollowupFieldName(f.name),
    ) ?? null
  );
}

async function loadAgentRecipientPhone(
  supabase: SupabaseClient,
  userId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("profiles")
    .select("whatsapp_number")
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return null;
  return normalizeAgentWhatsappNumber(
    (data as { whatsapp_number?: unknown }).whatsapp_number,
  );
}

/**
 * The creator's full saved reminder list (migration 215):
 * `whatsapp_numbers` when present/non-empty, else the legacy
 * single `whatsapp_number` as a one-element list.
 */
async function loadAgentRecipientPhones(
  supabase: SupabaseClient,
  userId: string,
): Promise<string[]> {
  const { data, error } = await supabase
    .from("profiles")
    .select("whatsapp_number, whatsapp_numbers")
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return [];
  const rec = data as { whatsapp_number?: unknown; whatsapp_numbers?: unknown };
  const list = parseRecipientPhones(rec.whatsapp_numbers);
  if (list && list.length > 0) return list;
  const single = normalizeAgentWhatsappNumber(rec.whatsapp_number);
  return single ? [single] : [];
}

/** Effective stored recipient list for a linked row (list ?? legacy single). */
function effectiveStoredList(row: {
  recipient_phones: string[] | null;
  recipient_phone: string | null;
}): string[] {
  if (row.recipient_phones && row.recipient_phones.length > 0) return row.recipient_phones;
  return row.recipient_phone ? [row.recipient_phone] : [];
}

/**
 * Resolve an explicit recipient LIST against a stored row (or a
 * create). Unchanged lists keep the stored custom flag and every
 * delivery record; changed lists mark custom only when they also
 * differ from the current Settings list, and deliveries merge so
 * already-sent recipients are never re-sent.
 */
function resolveExplicitList(
  explicitList: string[],
  profilePhones: string[],
  stored: LinkRow | null,
): {
  recipient_phones: string[];
  recipient_phone: string;
  recipient_custom: boolean;
  recipient_deliveries: RecipientDelivery[];
} {
  const unchanged =
    stored !== null && recipientListsEqual(explicitList, effectiveStoredList(stored));
  return {
    recipient_phones: explicitList,
    recipient_phone: explicitList[0],
    recipient_custom: unchanged
      ? stored.recipient_custom
      : !recipientListsEqual(explicitList, profilePhones),
    recipient_deliveries: mergeRecipientDeliveries(
      stored?.recipient_deliveries ?? null,
      explicitList,
    ),
  };
}

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

async function findOpenLink(
  supabase: SupabaseClient,
  accountId: string,
  runId: string,
  createdBy?: string | null,
  statuses: string[] = ["scheduled", "failed", "partial", "processing"],
): Promise<LinkRow | null> {
  let query = supabase
    .from("whatsapp_followups")
    .select("id, status, created_by, recipient_phone, recipient_phones, recipient_deliveries, recipient_custom")
    .eq("account_id", accountId)
    .eq("source_kind", WORKSPACE_FOLLOWUP_SOURCE_KIND)
    .eq("source_run_id", runId)
    .in("status", statuses);
  // Salespeople only ever load/update their OWN open reminder. The
  // previous owner's row is left untouched for its creator. Admins
  // omit this filter (any row is manageable under the admin
  // override, preserving existing admin behaviour).
  if (createdBy) query = query.eq("created_by", createdBy);
  // An admin may see several creators' open reminders for the same
  // lead (per-creator linkage): pick a stable row instead of letting
  // maybeSingle fail on multiple matches.
  const { data, error } = await query
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const found = (data as Record<string, unknown> | null) ?? null;
  if (!found) return null;
  return {
    id: found.id as string,
    status: found.status as string,
    created_by: (found.created_by as string | null) ?? null,
    recipient_phone: (found.recipient_phone as string | null) ?? null,
    recipient_phones: parseRecipientPhones(found.recipient_phones),
    recipient_deliveries: parseRecipientDeliveries(found.recipient_deliveries),
    recipient_custom: (found.recipient_custom as boolean | null) ?? false,
  };
}

/**
 * The open linked reminder this caller may manage right now:
 * a salesperson gets ONLY their own row (a previous owner's row is
 * never taken over); an admin gets their own first, else any open
 * row (the existing admin override).
 */
async function findManageableOpenLink(
  supabase: SupabaseClient,
  args: {
    accountId: string;
    runId: string;
    role: AccountRole;
    userId: string;
  },
): Promise<LinkRow | null> {
  const own = await findOpenLink(
    supabase,
    args.accountId,
    args.runId,
    args.userId,
  );
  if (own) return own;
  if (hasMinRole(args.role, "admin")) {
    return findOpenLink(supabase, args.accountId, args.runId);
  }
  return null;
}

/**
 * GET /api/flows/[id]/followup-reminder?flow_run_id=… — fetch the
 * open linked reminder for prefill (message + scheduled time), or
 * { reminder: null } when there is none. Agent+. Same ownership
 * rules as POST/DELETE.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const url = new URL(request.url);
    const runId = url.searchParams.get("flow_run_id");
    if (!runId) {
      return bad("flow_run_id is required.");
    }
    const flow = await loadFlow(supabase, accountId, id);
    if (!flow || flow.kind !== "meta_lead_ads") {
      return bad("Not found.", 404);
    }
    const run = await loadRun(supabase, accountId, id, runId);
    if (!run) {
      return bad("Run not found.", 404);
    }
    if (role === "agent") {
      // Agents WITHOUT View All Conversations may only read their own
      // assigned leads (same not-found shape as a foreign run).
      // Agents WITH View All read any account lead, like owners/admins.
      const { resolveWorkspaceVisibility } = await import(
        "@/lib/inbox/assignment-access"
      );
      const { restricted } = await resolveWorkspaceVisibility(
        supabase,
        accountId,
        userId,
        role,
      );
      if (restricted) {
      const owned = await isRunOwnedByUser(supabase, {
        accountId,
        flowId: id,
        runId,
        userId,
      });
      if (!owned) return bad("Run not found.", 404);
      }
    }
    const linked = await findManageableOpenLink(supabase, {
      accountId,
      runId,
      role,
      userId,
    });
    if (!linked) {
      return NextResponse.json({ reminder: null });
    }
    const { data, error } = await supabase
      .from("whatsapp_followups")
      .select("id, scheduled_for, message_text, status, recipient_phone, recipient_phones")
      .eq("id", linked.id)
      .eq("account_id", accountId)
      .maybeSingle();
    if (error) throw error;
    const row = (data as Record<string, unknown> | null) ?? null;
    if (!row) {
      return NextResponse.json({ reminder: null });
    }
    return NextResponse.json({
      reminder: {
        id: row.id,
        scheduled_for: row.scheduled_for,
        message_text: row.message_text,
        status: row.status,
        recipient_phone: (row.recipient_phone as string | null) ?? null,
        recipient_phones: parseRecipientPhones(row.recipient_phones),
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return bad("Invalid JSON body.");
    }
    const runId = body.flow_run_id;
    const scheduledFor = body.scheduled_for;
    if (typeof runId !== "string" || !runId) {
      return bad("flow_run_id is required.");
    }
    if (typeof scheduledFor !== "string" || !scheduledFor) {
      return bad("scheduled_for is required.");
    }

    const flow = await loadFlow(supabase, accountId, id);
    if (!flow || flow.kind !== "meta_lead_ads") {
      return bad("Not found.", 404);
    }
    const run = await loadRun(supabase, accountId, id, runId);
    if (!run) {
      return bad("Run not found.", 404);
    }
    const field = await loadFollowupField(supabase, accountId, id);
    if (!field) {
      return bad(
        "The Next Follow-up Date & Time column is not available on this table.",
      );
    }
    // Salespeople may only schedule reminders for leads currently
    // assigned to them. This is the live assignment check (the
    // Assigned To cell), so a lead handed over by another creator or
    // admin is allowed — the reminder is linked to the caller, never
    // to the previous owner. Foreign-tenant runs already 404 above.
    if (role === "agent") {
      const owned = await isRunOwnedByUser(supabase, {
        accountId,
        flowId: id,
        runId,
        userId,
      });
      if (!owned) {
        return bad(
          "You can only schedule follow-ups for leads assigned to you.",
          403,
        );
      }
    }

    // The reminder must match the persisted cell value — never a
    // stale dialog payload. The cell save already normalized the
    // instant to ISO, so this is an exact comparison. Skipped for
    // read-only pre-validation (validate_only): the cell is written
    // only after the dialog's pre-check passes.
    if (body.validate_only !== true) {
    const { data: storedRow, error: storedErr } = await supabase
      .from("workspace_values")
      .select("value_text")
      .eq("field_id", field.id)
      .eq("flow_run_id", runId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (storedErr) throw storedErr;
    const stored = (storedRow as { value_text: string | null } | null)
      ?.value_text;
    if (!stored || stored !== scheduledFor) {
      return bad(
        "The follow-up changed. Refresh the table and select the date and time again.",
        409,
      );
    }
    }

    const rawMessage = body.message;
    const messageText =
      typeof rawMessage === "string" && rawMessage.trim() !== ""
        ? rawMessage
        : buildWorkspaceFollowupMessage({
            name:
              typeof body.lead_name === "string" ? body.lead_name : null,
            phone:
              typeof body.lead_phone === "string" ? body.lead_phone : null,
          });

    let input;
    try {
      // contact_id is always NULL (personal reminder); past times
      // are rejected, never silently shifted — same rules as the
      // Reminders page.
      input = validateFollowupInput({
        contact_id: null,
        scheduled_for: scheduledFor,
        message_text: messageText,
      });
    } catch (err) {
      return bad(err instanceof Error ? err.message : "Invalid input.");
    }

    const profile_phone = await loadAgentRecipientPhone(supabase, userId);
    const profilePhones = await loadAgentRecipientPhones(supabase, userId);

    // Per-reminder destination override from the Schedule Follow-up
    // dialog. `recipient_phones` (list) wins when provided; the
    // legacy single `recipient_phone` is still accepted. Provided
    // values are normalized with the same rules as Settings; an
    // invalid one is a 400 (never silently replaced, never the
    // lead's number). Absent falls back to legacy per-row behaviour.
    const rawRecipient = body.recipient_phone;
    let explicitRecipient: string | null = null;
    if (typeof rawRecipient === "string" && rawRecipient.trim() !== "") {
      const normalized = normalizeAgentWhatsappNumber(rawRecipient);
      if (!normalized) {
        return bad("Enter a valid WhatsApp number to receive this reminder.");
      }
      explicitRecipient = normalized;
    }
    let explicitList: string[] | null = null;
    if (body.recipient_phones !== undefined) {
      try {
        explicitList = normalizeRecipientPhones(body.recipient_phones);
      } catch (err) {
        return bad(err instanceof Error ? err.message : "Invalid recipients.");
      }
      if (explicitList.length === 0) {
        return bad("Add at least one WhatsApp number to receive this reminder.");
      }
    }

    const existing = await findManageableOpenLink(supabase, {
      accountId,
      runId,
      role,
      userId,
    });

    // Meta-lead guard: a destination being SET must not belong to a
    // Meta Lead Ads lead of this account (all tables). Updates that
    // keep the stored recipients are untouched, so editing a message
    // or rescheduling never trips on an unchanged number; creates
    // fall back to the profile snapshot (which then IS the new
    // recipient list). Runs before any write, so a rejected number
    // creates nothing. Every recipient in a newly-set list is
    // checked independently.
    const existingEffective = existing ? effectiveStoredList(existing) : [];
    const recipientChanging =
      explicitRecipient !== null &&
      (!existing || explicitRecipient !== existing.recipient_phone);
    const listChanging =
      explicitList !== null &&
      (!existing || !recipientListsEqual(explicitList, existingEffective));
    const guardCandidates: string[] =
      explicitList !== null
        ? listChanging
          ? explicitList
          : []
        : explicitRecipient !== null
          ? recipientChanging
            ? [explicitRecipient]
            : []
          : existing
            ? []
            : profilePhones;
    for (const candidate of guardCandidates) {
      if (await isMetaLeadPhoneNumber(supabase, candidate)) {
        return NextResponse.json(
          { error: META_LEAD_PHONE_ERROR, code: META_LEAD_PHONE_CODE },
          { status: 400 },
        );
      }
    }

    // Read-only pre-validation for the Schedule dialog: every check
    // above runs, then this returns without creating or updating
    // anything — so a rejected number never leaves a partially
    // updated follow-up cell behind.
    if (body.validate_only === true) {
      return NextResponse.json({ valid: true });
    }
    if (existing) {
      if (existing.status === "processing") {
        return bad(
          "The reminder is being sent right now. Try again in a moment.",
          409,
        );
      }
      if (!canManageReminder(role, existing, userId)) {
        return bad(
          "Only the reminder creator or an admin can change it.",
          403,
        );
      }
      // Persist the resolved pair: an unchanged dialog keeps the
      // row's stored flag (never flips auto-follow to custom);
      // an actual change marks custom only when it also differs
      // from the current Settings number.
      const resolved = resolveRecipientUpdate(
        { recipient_phone: existing.recipient_phone, recipient_custom: existing.recipient_custom },
        explicitRecipient,
        profile_phone,
      );
      const listResolved =
        explicitList !== null
          ? resolveExplicitList(explicitList, profilePhones, existing)
          : null;
      const { data, error } = await supabase
        .from("whatsapp_followups")
        .update({
          scheduled_for: input.scheduled_for,
          message_text: input.message_text,
          status: "scheduled",
          failure_reason: null,
          failed_at: null,
          recipient_phone: listResolved?.recipient_phone ?? resolved.recipient_phone,
          recipient_custom: listResolved?.recipient_custom ?? resolved.recipient_custom,
          ...(listResolved
            ? {
                recipient_phones: listResolved.recipient_phones,
                recipient_deliveries: listResolved.recipient_deliveries,
              }
            : {}),
        })
        .eq("id", existing.id)
        .eq("account_id", accountId)
        .select("id, scheduled_for, message_text, status, recipient_phone, recipient_phones")
        .single();
      if (error) throw error;
      const row = data as Record<string, unknown>;
      return NextResponse.json({
        reminder: {
          id: row.id,
          scheduled_for: row.scheduled_for,
          message_text: row.message_text,
          status: row.status,
          recipient_phone: row.recipient_phone ?? null,
          recipient_phones: parseRecipientPhones(row.recipient_phones),
          created: false,
        },
      });
    }

    const created = resolveRecipientUpdate(null, explicitRecipient, profile_phone);
    // List snapshot for creation: explicit list wins; otherwise a
    // multi-number Settings list is snapshotted as-is; a single
    // Settings number keeps the exact legacy insert shape.
    const createdList =
      explicitList !== null
        ? resolveExplicitList(explicitList, profilePhones, null)
        : profilePhones.length > 1
          ? {
              recipient_phones: profilePhones,
              recipient_phone: profilePhones[0],
              recipient_custom: false,
              recipient_deliveries: freshRecipientDeliveries(profilePhones),
            }
          : null;
    if (!createdList && !created.recipient_phone) {
      return bad(
        "Add your WhatsApp number in Settings → Reminder WhatsApp Number before creating a reminder.",
      );
    }

    const { data, error } = await supabase
      .from("whatsapp_followups")
      .insert({
        account_id: accountId,
        recipient_phone: createdList?.recipient_phone ?? created.recipient_phone,
        recipient_custom: createdList?.recipient_custom ?? created.recipient_custom,
        ...(createdList
          ? {
              recipient_phones: createdList.recipient_phones,
              recipient_deliveries: createdList.recipient_deliveries,
            }
          : {}),
        contact_id: null,
        conversation_id: null,
        scheduled_for: input.scheduled_for,
        message_text: input.message_text,
        template_name: null,
        template_language: null,
        status: "scheduled",
        created_by: userId,
        source_kind: WORKSPACE_FOLLOWUP_SOURCE_KIND,
        source_run_id: runId,
      })
      .select("id, scheduled_for, message_text, status, recipient_phone, recipient_phones")
      .single();
    if (error) {
      // Lost a concurrent insert race: the winner's row is now the
      // link target — update it instead of duplicating.
      const code = (error as { code?: unknown }).code;
      if (code === "23505") {
        const winner = await findManageableOpenLink(supabase, {
          accountId,
          runId,
          role,
          userId,
        });
        if (!winner) {
          // Lost the race to a row this caller cannot manage (for
          // example the legacy per-lead index is still in place).
          // Never surface a raw DB error.
          return bad(
            "A reminder for this lead was just created by someone else. Refresh the table and try again.",
            409,
          );
        }
        if (winner.status === "processing") {
          return bad(
            "The reminder is being sent right now. Try again in a moment.",
            409,
          );
        }
        if (!canManageReminder(role, winner, userId)) {
          return bad(
            "Only the reminder creator or an admin can change it.",
            403,
          );
        }
        const raced = resolveRecipientUpdate(
          { recipient_phone: winner.recipient_phone, recipient_custom: winner.recipient_custom },
          explicitRecipient,
          profile_phone,
        );
        const racedList =
          explicitList !== null
            ? resolveExplicitList(explicitList, profilePhones, winner)
            : createdList;
        const { data: updated, error: updateErr } = await supabase
          .from("whatsapp_followups")
          .update({
            scheduled_for: input.scheduled_for,
            message_text: input.message_text,
            status: "scheduled",
            failure_reason: null,
            failed_at: null,
            recipient_phone: racedList?.recipient_phone ?? raced.recipient_phone,
            recipient_custom: racedList?.recipient_custom ?? raced.recipient_custom,
            ...(racedList
              ? {
                  recipient_phones: racedList.recipient_phones,
                  recipient_deliveries: racedList.recipient_deliveries,
                }
              : {}),
          })
          .eq("id", winner.id)
          .eq("account_id", accountId)
          .select("id, scheduled_for, message_text, status, recipient_phone, recipient_phones")
          .single();
        if (updateErr) throw updateErr;
        const row = updated as Record<string, unknown>;
        return NextResponse.json({
          reminder: {
            id: row.id,
            scheduled_for: row.scheduled_for,
            message_text: row.message_text,
            status: row.status,
            recipient_phone: row.recipient_phone ?? null,
            recipient_phones: parseRecipientPhones(row.recipient_phones),
            created: false,
          },
        });
      }
      throw error;
    }
    const row = data as Record<string, unknown>;
    return NextResponse.json(
      {
        reminder: {
          id: row.id,
          scheduled_for: row.scheduled_for,
          message_text: row.message_text,
          status: row.status,
          recipient_phone: row.recipient_phone ?? null,
          recipient_phones: parseRecipientPhones(row.recipient_phones),
          created: true,
        },
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * DELETE /api/flows/[id]/followup-reminder — cancel the linked
 * reminder after its follow-up cell was cleared. Agent+.
 *
 * Only a still-scheduled reminder is cancelled. Sent, failed,
 * processing, and cancelled rows are never touched (a sent
 * reminder is history; a failed one stays visible in the
 * Reminders page). Manual reminders (no source link) can never
 * match.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { supabase, accountId, userId, role } = await requireRole("agent");
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return bad("Invalid JSON body.");
    }
    const runId = body.flow_run_id;
    if (typeof runId !== "string" || !runId) {
      return bad("flow_run_id is required.");
    }

    const flow = await loadFlow(supabase, accountId, id);
    if (!flow || flow.kind !== "meta_lead_ads") {
      return bad("Not found.", 404);
    }
    const run = await loadRun(supabase, accountId, id, runId);
    if (!run) {
      return bad("Run not found.", 404);
    }
    if (role === "agent") {
      const owned = await isRunOwnedByUser(supabase, {
        accountId,
        flowId: id,
        runId,
        userId,
      });
      if (!owned) return bad("Run not found.", 404);
    }

    // Salespeople only cancel their OWN scheduled linked reminder: a
    // previous owner's reminder survives a handover untouched, but
    // clearing the cell must never silently cancel it (the ownership
    // check below returns 403 instead). Admins keep the any-owner
    // override — own reminder first, otherwise any scheduled one.
    const own = await findOpenLink(supabase, accountId, runId, userId, [
      "scheduled",
    ]);
    const row =
      own ??
      (await findOpenLink(supabase, accountId, runId, undefined, [
        "scheduled",
      ]));
    if (!row) {
      return NextResponse.json({ cancelled: false });
    }
    if (!canManageReminder(role, row, userId)) {
      return bad("Only the reminder creator or an admin can change it.", 403);
    }
    const { error: cancelErr } = await supabase
      .from("whatsapp_followups")
      .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("account_id", accountId);
    if (cancelErr) throw cancelErr;
    return NextResponse.json({ cancelled: true, id: row.id });
  } catch (err) {
    return toErrorResponse(err);
  }
}
