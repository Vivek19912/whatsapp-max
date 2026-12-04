// ============================================================
// Meta CRM workspace-origin — dataset-specific delivery lookup
// for the Workspace Lead Quality dropdown.
//
// Purpose: given one lead (flow_id + run_id) and one CRM event
// name, answer "what is the delivery state for the CURRENT
// configured dataset Y, and if Not sent there, which historical
// sent occurrence (dataset X) should be submitted to Y?"
//
// Read-only: never writes, never touches Meta. Used by the
// Workspace dropdown to show Not sent / Sent for Y and to build
// the confirmation dialog. Submission itself reuses the existing
// audited replay path (POST /api/integrations/meta-crm/replays
// with original_event_id) — no new write path, no bulk, no
// automatic backfill.
//
// Tenant isolation: every query is account-scoped; the run must
// belong to this account + flow. Destination is always the
// account's current verified config dataset — never a
// frontend-supplied dataset id.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  getAccountInitialEventName,
  getCrmAccessToken,
  getCrmFeedbackConfig,
  isFlowAllowedForCrm,
} from "./feedback";
import {
  canonicalEquivalents,
  isCrmEventName,
  type CrmEventName,
  type CrmRequestBody,
} from "./lead-quality";
import {
  prepareDeliveryPreview,
  type DeliveryTypeLabel,
} from "./delivery-preview";
import { resolveLeadMatchHashes } from "./matching";

export interface WorkspaceOriginInfo {
  originalEventId: string;
  eventName: CrmEventName;
  fromQuality: string;
  toQuality: string;
  eventTime: string;
  metaLeadId: string;
  leadName: string | null;
  tableName: string | null;
  originalDatasetId: string;
  destinationDatasetId: string;
  originalStatus: string;
  originalSentAt: string | null;
  /** Current delivery state for Y: sent / pending / null (Not sent). */
  currentStatus: "sent" | "pending" | "failed" | "skipped" | null;
  /** Exact-payload preview; null when preparation failed. */
  payloadPreview: WorkspacePayloadPreview | null;
}

export type WorkspaceOriginReason =
  | "missing_params"
  | "run_not_found"
  | "no_meta_lead"
  | "unmapped"
  | "disabled"
  | "table_not_selected"
  | "no_token"
  | "already_sent"
  | "already_queued"
  | "no_history";

/**
 * Exact-payload prepare for the confirmation dialog: the COMPLETE
 * backend-built request body for the destination dataset plus the
 * signed preview token the confirm endpoint redeems. Never touches
 * Meta.
 */
export interface WorkspacePayloadPreview {
  requestBody: CrmRequestBody;
  payloadHash: string;
  previewToken: string;
  deliveryType: DeliveryTypeLabel;
  eventTime: number;
  expiresAt: number;
}

export interface WorkspaceOriginFirstSend {
  eventName: CrmEventName;
  displayValue: string;
  metaLeadId: string;
  leadName: string | null;
  tableName: string | null;
  destinationDatasetId: string;
  /**
   * Pinned occurrence for the first delivery, fixed at prepare
   * time and carried through confirm — never the send moment.
   */
  occurrenceTimeIso: string;
  /** Exact-payload preview; null when preparation failed. */
  payloadPreview: WorkspacePayloadPreview | null;
}

export interface WorkspaceOriginResult {
  eligible: boolean;
  reason: WorkspaceOriginReason | null;
  message: string;
  info: WorkspaceOriginInfo | null;
  currentDatasetId: string | null;
  metaLeadId: string | null;
  /**
   * First-time send preview, present only when `reason` is
   * `no_history`. Carries the read-only confirmation details
   * (lead identity + current destination) so the dropdown can
   * offer a first delivery without a historical occurrence.
   */
  firstSend?: WorkspaceOriginFirstSend | null;
}

function rankStatus(s: unknown): number {
  return s === "sent"
    ? 0
    : s === "pending"
      ? 1
      : s === "failed"
        ? 2
        : s === "skipped"
          ? 3
          : 4;
}

/**
 * Read-only lookup for one Workspace lead + event name.
 * Returns eligible:true only when a historical SENT occurrence
 * exists for another dataset and Y has no sent/pending delivery.
 */
export async function getWorkspaceOrigin(
  db: SupabaseClient,
  args: {
    accountId: string;
    flowId: string;
    runId: string;
    eventName: CrmEventName;
  },
): Promise<WorkspaceOriginResult> {
  const flowId = args.flowId.trim();
  const runId = args.runId.trim();
  if (!flowId || !runId) {
    return {
      eligible: false,
      reason: "missing_params",
      message: "Lead reference is missing.",
      info: null,
      currentDatasetId: null,
      metaLeadId: null,
    };
  }
  if (!isCrmEventName(args.eventName)) {
    return {
      eligible: false,
      reason: "unmapped",
      message: "This status does not map to a Meta event.",
      info: null,
      currentDatasetId: null,
      metaLeadId: null,
    };
  }

  // Run must belong to this account + flow.
  const { data: run, error: runErr } = await db
    .from("flow_runs")
    .select("id")
    .eq("id", runId)
    .eq("account_id", args.accountId)
    .eq("flow_id", flowId)
    .maybeSingle();
  if (runErr) throw runErr;
  if (!run) {
    return {
      eligible: false,
      reason: "run_not_found",
      message: "Lead not found for this workspace.",
      info: null,
      currentDatasetId: null,
      metaLeadId: null,
    };
  }

  // Resolve Meta lead id for this run.
  const { data: sub, error: subErr } = await db
    .from("meta_lead_submissions")
    .select("meta_lead_id")
    .eq("account_id", args.accountId)
    .eq("flow_run_id", runId)
    .maybeSingle();
  if (subErr) throw subErr;
  const metaLeadId =
    (sub as { meta_lead_id?: unknown } | null)?.meta_lead_id ?? null;
  if (typeof metaLeadId !== "string" || metaLeadId.trim() === "") {
    return {
      eligible: false,
      reason: "no_meta_lead",
      message: "This lead has no Meta Lead ID and cannot be sent to Meta.",
      info: null,
      currentDatasetId: null,
      metaLeadId: null,
    };
  }
  const leadId = metaLeadId.trim();

  const config = await getCrmFeedbackConfig(db, args.accountId).catch(
    () => null,
  );
  const datasetY =
    config &&
    typeof config.dataset_id === "string" &&
    config.dataset_id !== ""
      ? config.dataset_id
      : null;
  if (!config || !config.enabled || !datasetY) {
    return {
      eligible: false,
      reason: "disabled",
      message: "CRM feedback is disabled or has no dataset configured.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }

  if (!(await isFlowAllowedForCrm(db, args.accountId, flowId))) {
    return {
      eligible: false,
      reason: "table_not_selected",
      message:
        "Meta CRM sending is disabled for this Workspace table. Enable this table in CRM Integration settings to send events.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }

  try {
    await getCrmAccessToken(db, args.accountId);
  } catch {
    return {
      eligible: false,
      reason: "no_token",
      message: "No Meta CRM access token is configured for this workspace.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }

  // Current delivery for Y: ledger rows for Y + replays to Y.
  // Sent or pending for Y blocks a new submission. Canonical and
  // legacy variants are equivalent (an X-sent legacy row counts
  // toward Y status without rewriting history).
  const equivalents = canonicalEquivalents(args.eventName);
  let currentStatus: WorkspaceOriginInfo["currentStatus"] = null;
  try {
    const { data: ledgerY } = await db
      .from("meta_crm_events")
      .select("status, created_at, event_name")
      .eq("account_id", args.accountId)
      .eq("meta_lead_id", leadId)
      .in("event_name", equivalents)
      .eq("dataset_id", datasetY)
      .order("created_at", { ascending: false })
      .limit(25);
    const ledgerRows = ((ledgerY ?? []) as Array<{
      status?: unknown;
      created_at?: unknown;
    }>)
      .filter((r) => typeof r.status === "string")
      .sort((a, b) => rankStatus(a.status) - rankStatus(b.status));
    if (ledgerRows.length > 0) {
      const s = ledgerRows[0].status as string;
      if (s === "sent" || s === "pending" || s === "failed" || s === "skipped") {
        currentStatus = s;
      }
    }
  } catch {
    // Read-only probe: ignore and fall through to replay check.
  }

  try {
    const { data: replayY } = await db
      .from("meta_crm_replays")
      .select("status, created_at, event_name")
      .eq("account_id", args.accountId)
      .eq("meta_lead_id", leadId)
      .in("event_name", equivalents)
      .eq("destination_dataset_id", datasetY)
      .order("created_at", { ascending: false })
      .limit(25);
    const replayRows = ((replayY ?? []) as Array<{
      status?: unknown;
      created_at?: unknown;
    }>)
      .filter((r) => typeof r.status === "string")
      .sort((a, b) => rankStatus(a.status) - rankStatus(b.status));
    if (replayRows.length > 0) {
      const rs = replayRows[0].status as string;
      // Replay sent/pending outranks ledger failed/skipped for Y.
      if (rs === "sent" || rs === "pending") {
        currentStatus = rs;
      } else if (currentStatus === null && (rs === "failed" || rs === "skipped")) {
        currentStatus = rs;
      }
    }
  } catch {
    // Missing table (pre-188) → ledger only.
  }

  if (currentStatus === "sent") {
    return {
      eligible: false,
      reason: "already_sent",
      message: "This event has already been sent to the current dataset.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }
  if (currentStatus === "pending") {
    return {
      eligible: false,
      reason: "already_queued",
      message: "This event is already queued for the current dataset.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }

  // Lead + table display names for the confirmation dialog.
  // Shared by the replay path (historical occurrence) and the
  // first-time path (no history): both need the lead identity
  // and the current destination before asking for confirmation.
  async function resolveLeadDisplayNames(): Promise<{ leadName: string | null; tableName: string | null }> {
    let leadName: string | null = null;
    let tableName: string | null = null;
    try {
      const { data: runRow } = await db
        .from("flow_runs")
        .select("contact_id")
        .eq("id", runId)
        .eq("account_id", args.accountId)
        .maybeSingle();
      const contactId = (runRow as { contact_id?: unknown } | null)?.contact_id;
      if (typeof contactId === "string" && contactId !== "") {
        const { data: contact } = await db
          .from("contacts")
          .select("name")
          .eq("id", contactId)
          .eq("account_id", args.accountId)
          .maybeSingle();
        const nm = (contact as { name?: unknown } | null)?.name;
        if (typeof nm === "string" && nm.trim() !== "") leadName = nm.trim();
      }
    } catch {
      leadName = null;
    }
    try {
      const { data: flowRow } = await db
        .from("flows")
        .select("name")
        .eq("id", flowId)
        .eq("account_id", args.accountId)
        .maybeSingle();
      const fn = (flowRow as { name?: unknown } | null)?.name;
      if (typeof fn === "string" && fn.trim() !== "") tableName = fn.trim();
    } catch {
      tableName = null;
    }
    return { leadName, tableName };
  }

  // Historical sent occurrence (any dataset), newest first.
  // Includes legacy variants so an X-sent legacy row can seed a
  // canonical Y submission without rewriting history.
  const { data: hist, error: histErr } = await db
    .from("meta_crm_events")
    .select(
      "id, from_quality, to_quality, event_time, event_name, dataset_id, status, sent_at",
    )
    .eq("account_id", args.accountId)
    .eq("meta_lead_id", leadId)
    .in("event_name", equivalents)
    .eq("status", "sent")
    .order("created_at", { ascending: false })
    .limit(10);
  if (histErr) throw histErr;
  const histRows = ((hist ?? []) as Array<Record<string, unknown>>).filter(
    (r) => typeof r.id === "string" && r.id !== "",
  );
  if (histRows.length === 0) {
    // No historical sent row for this lead + event. This no
    // longer blocks a first delivery: the caller can create one
    // new ledger row for Y. Include the read-only confirmation
    // details (lead identity + current destination) so the
    // dropdown can ask for confirmation first.
    const { leadName: firstLeadName, tableName: firstTableName } =
      await resolveLeadDisplayNames();
    // The first-delivery occurrence is fixed at prepare time and
    // pinned by the preview token through confirm — the exact
    // timestamp Meta receives, shown before anything is written.
    const firstOccurrenceIso = new Date().toISOString();
    return {
      eligible: false,
      reason: "no_history",
      message:
        "No previous delivery exists for this event. Confirm to send it to the current dataset for the first time.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
      firstSend: {
        eventName: args.eventName,
        displayValue: "",
        metaLeadId: leadId,
        leadName: firstLeadName,
        tableName: firstTableName,
        destinationDatasetId: datasetY,
        occurrenceTimeIso: firstOccurrenceIso,
        payloadPreview: await buildWorkspacePayloadPreview(db, {
          kind: "ledger-first",
          deliveryType: "First delivery",
          accountId: args.accountId,
          runId,
          eventName: args.eventName,
          eventTimeIso: firstOccurrenceIso,
          metaLeadId: leadId,
          destinationDatasetId: datasetY,
        }),
      },
    };
  }
  // Prefer a row from another dataset; if all are for Y (should
  // have been caught above) treat as already sent.
  const other =
    histRows.find(
      (r) => typeof r.dataset_id === "string" && r.dataset_id !== datasetY,
    ) ?? null;
  if (!other) {
    return {
      eligible: false,
      reason: "already_sent",
      message: "This event has already been sent to the current dataset.",
      info: null,
      currentDatasetId: datasetY,
      metaLeadId: leadId,
    };
  }

  // Lead + table display names for the replay confirmation dialog.
  const { leadName, tableName } = await resolveLeadDisplayNames();

  const otherDatasetId =
    typeof other.dataset_id === "string" ? other.dataset_id : "";
  return {
    eligible: true,
    reason: null,
    message: "Ready to submit this event to the current dataset.",
    info: {
      originalEventId: other.id as string,
      eventName: args.eventName,
      fromQuality: typeof other.from_quality === "string" ? other.from_quality : "",
      toQuality: typeof other.to_quality === "string" ? other.to_quality : "",
      eventTime: typeof other.event_time === "string" ? other.event_time : "",
      metaLeadId: leadId,
      leadName,
      tableName,
      originalDatasetId: otherDatasetId,
      destinationDatasetId: datasetY,
      originalStatus: "sent",
      originalSentAt:
        typeof other.sent_at === "string" ? (other.sent_at as string) : null,
      currentStatus,
      // Cross-dataset payload: the ORIGINAL occurrence timestamp
      // (preserved, never refreshed) for the NEW destination —
      // the same bytes the replay drain transmits.
      payloadPreview: await buildWorkspacePayloadPreview(db, {
        kind: "replay",
        deliveryType: "Cross-dataset delivery",
        accountId: args.accountId,
        runId,
        eventName: args.eventName,
        eventTimeIso: typeof other.event_time === "string" ? other.event_time : "",
        metaLeadId: leadId,
        destinationDatasetId: datasetY,
        originalEventId: other.id as string,
      }),
    },
    currentDatasetId: datasetY,
    metaLeadId: leadId,
  };
}

/**
 * Build the exact cross-dataset/first-delivery payload preview.
 * Read-only: resolves current match hashes (server-side only) and
 * binds every input into a signed token. Returns null when the
 * inputs are incomplete — the confirm path re-validates strictly.
 */
async function buildWorkspacePayloadPreview(
  db: SupabaseClient,
  args: {
    kind: "ledger-first" | "replay";
    deliveryType: DeliveryTypeLabel;
    accountId: string;
    runId: string;
    eventName: CrmEventName;
    eventTimeIso: string;
    metaLeadId: string;
    destinationDatasetId: string;
    originalEventId?: string;
  },
): Promise<WorkspacePayloadPreview | null> {
  try {
    if (!args.eventTimeIso || Number.isNaN(Date.parse(args.eventTimeIso))) return null;
    const match = await resolveLeadMatchHashes(db, { accountId: args.accountId, runId: args.runId });
    const prepared = prepareDeliveryPreview({
      kind: args.kind,
      accountId: args.accountId,
      datasetId: args.destinationDatasetId,
      eventName: args.eventName,
      eventTimeIso: args.eventTimeIso,
      metaLeadId: args.metaLeadId,
      match: { em: match.em, ph: match.ph },
      originalEventId: args.originalEventId ?? null,
      // First deliveries use the current workspace mapping;
      // replays preserve the original occurrence byte-identically.
      initialEventName:
        args.kind === "ledger-first"
          ? await getAccountInitialEventName(db, args.accountId)
          : undefined,
    });
    return {
      requestBody: prepared.requestBody,
      payloadHash: prepared.payloadHash,
      previewToken: prepared.previewToken,
      deliveryType: args.deliveryType,
      eventTime: prepared.eventTime,
      expiresAt: prepared.expiresAt,
    };
  } catch {
    return null;
  }
}
