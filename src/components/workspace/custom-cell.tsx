"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { Check, ExternalLink, Loader2 } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { formatWorkspaceCurrency } from "@/lib/currency";
import {
  displayWorkspaceValue,
  parseMultiSelectValue,
  resolveWorkspaceCurrency,
  type WorkspaceField,
} from "@/lib/flows/workspace-fields";
import {
  ASSIGNED_TO_CLEAR_SENTINEL,
  ASSIGNED_TO_UNASSIGNED,
  buildAssigneeOptions,
  isAssigneeField,
  resolveAssigneeDisplay,
  type AssigneeMember,
} from "@/lib/flows/workspace-assignee";
import {
  assigneeChipFor,
  getSelectChip,
  UNASSIGNED_CHIP,
  type SelectChip,
} from "@/lib/flows/workspace-select-chips";
import { defaultBusinessValue, isLeadQualityField } from "@/lib/flows/workspace-defaults";
import { LEAD_QUALITY_OPTIONS, buildCrmEventsUrl, leadQualityToEvent, serializeCrmRequestBody, type CrmRequestBody } from "@/lib/meta-crm/lead-quality";
import { TextCellPopover } from "./text-cell-popover";
import { MetaPayloadDialog } from "./meta-payload-dialog";

/**
 * Visible Lead Quality dropdown options: Interested and Booked are
 * hidden from the selectable menu (presentation only, in canonical
 * order). The canonical five stay intact everywhere else — backend
 * validation, Meta event mapping, previews, and saved values. An
 * existing Interested/Booked row still renders its stored chip and
 * delivery badge; it just cannot be re-picked from the menu.
 */
export const LEAD_QUALITY_DROPDOWN_OPTIONS: readonly string[] =
  LEAD_QUALITY_OPTIONS.filter((o) => o !== "Interested" && o !== "Booked");

/**
 * Pretty-print the EXACT wire bytes of a previewed request body
 * (re-indent the serialized form, preserving the numeric-when-safe
 * `lead_id` encoding). Returns null when the body is malformed.
 */
export function prettyWireJson(body: CrmRequestBody): string | null {
  try {
    return JSON.stringify(JSON.parse(serializeCrmRequestBody(body)) as unknown, null, 2);
  } catch {
    return null;
  }
}

/**
 * Sheets-style value chip: compact rounded pill, colored
 * background + readable text, sized to its content. No borders,
 * shadows, gradients, or icons — color is decorative only, the
 * text label carries the meaning (and stays in the a11y tree).
 *
 * Exported for reuse: the Travel CRM dialog renders its
 * Received/Type/Stage dropdowns with this exact chip so the two
 * surfaces can never disagree on colors.
 */
export function SelectChipView({ chip, children }: { chip: SelectChip; children: string }) {
  return (
    <span
      className="inline-flex max-w-full items-center justify-center rounded-full px-2 py-0.5 align-middle text-[12px] leading-4 font-medium whitespace-nowrap"
      style={{ backgroundColor: chip.background, color: chip.color }}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

/**
 * Shared trigger styling for every Workspace select cell (Assigned
 * To, Type, Stage, Received, …). The trigger spans the whole cell
 * so clicking the chip OR empty space opens the existing dropdown;
 * hover border + focus ring (already on the trigger) signal
 * interactivity. The chevron svg rendered by the shared
 * SelectTrigger is hidden HERE ONLY — `[&_svg]:hidden` keeps the
 * icon in the a11y/DOM tree but removes the always-visible arrow
 * from every row so dense tables stay quiet. Chips, values,
 * options, keyboard handling, and persistence are untouched.
 *
 * Exported for reuse: the Travel CRM dialog's Received/Type/Stage
 * dropdowns share this exact trigger styling.
 */
export const SELECT_CELL_TRIGGER_CLASS =
  "h-8 w-full min-w-28 border-transparent bg-transparent px-1 text-[13px] hover:border-border data-[state=open]:border-border [&_svg]:hidden";

/**
 * Minimum filterable-option count before a search box appears at
 * the top of a select dropdown. Small lists (Type, Call Status…)
 * stay a plain menu; long ones (Stage, Received, big rosters) get
 * a filter. Clear is always pinned above the filter and never
 * filtered out.
 */
export const OPTION_SEARCH_THRESHOLD = 8;

export interface FilterableCellOption {
  value: string;
  label: string;
}

/**
 * Pure substring filter for dropdown options (case-insensitive,
 * matches label or value). Display-only: stored values are never
 * touched — a query that matches nothing simply shows no options.
 */
export function filterCellOptions<T extends FilterableCellOption>(
  options: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      o.value.toLowerCase().includes(q),
  );
}

/**
 * Keys the search box lets through to the enclosing Select
 * dropdown: Escape dismisses the menu, Tab moves focus out.
 * Every other key (characters, space, backspace, arrows, Enter,
 * shortcuts) is consumed by the text field — the Select popup's
 * own typeahead/keyboard navigation must never see it.
 */
export function searchBoxKeyShouldPropagate(key: string): boolean {
  return key === "Escape" || key === "Tab";
}

/**
 * Keydown guard for the dropdown search box (shared by Workspace
 * cell selects and the Travel CRM Departure Country/City
 * selects): stops propagation so the Select popup's typeahead
 * and list navigation — which `preventDefault()` printable keys
 * without checking whether the target is an editable input —
 * can never swallow keystrokes. Stopping propagation never
 * blocks the input itself (default behavior still edits text),
 * so typing, filtering, backspace, select-all, and caret keys
 * all work while Escape/Tab keep their dropdown behavior.
 */
export function onSearchBoxKeyDown(
  e: Pick<KeyboardEvent, "key" | "stopPropagation">,
): void {
  if (!searchBoxKeyShouldPropagate(e.key)) e.stopPropagation();
}

/**
 * Search box pinned to the top of long select dropdowns. Filters
 * the displayed options only (the query resets on close);
 * Escape dismisses and Tab moves focus out, while every other
 * key edits the query text (see onSearchBoxKeyDown).
 *
 * Exported for reuse: the Travel CRM dialog's long funnel
 * dropdowns (Received, Stage) share this exact search behavior.
 */
export function OptionSearchBox({
  query,
  onQuery,
  fieldName,
}: {
  query: string;
  onQuery: (query: string) => void;
  fieldName: string;
}) {
  return (
    <div className="p-1" onKeyDown={onSearchBoxKeyDown}>
      <Input
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder="Search options…"
        aria-label={`Search ${fieldName} options`}
        className="h-7 text-[13px]"
      />
    </div>
  );
}

/**
 * Delivery suffix for one Lead Quality option: the recorded
 * per-lead state for the mapped Meta event, if any. Kept
 * text-only so the status chip keeps its colors; the trigger
 * still shows the plain status chip (selected value vs delivery
 * state stay visually distinct).
 */
/**
 * Delivery badge text for a Lead Quality option, given the
 * recorded ledger status for its mapped event (undefined = never
 * recorded). Pure so the dropdown, the save toast, and tests share
 * one wording: Sent only after Meta confirms delivery, Queued
 * while pending, honest terminal states otherwise.
 */
export function leadQualityDeliveryLabel(status: string | undefined): string {
  switch (status) {
    case "sent":
      return "✓ Sent";
    case "pending":
      return "Queued";
    case "failed":
      return "Failed";
    case "skipped":
      return "Skipped";
    default:
      return "Not sent";
  }
}

function deliverySuffix(status: string | undefined) {
  const label = leadQualityDeliveryLabel(status);
  if (status === "sent") {
    return <span className="text-xs font-normal text-emerald-600"> · {label}</span>;
  }
  if (status === "pending") {
    return <span className="text-xs font-normal text-amber-600"> · {label}</span>;
  }
  if (status === "failed") {
    return <span className="text-xs font-normal text-destructive"> · {label}</span>;
  }
  if (status === "skipped") {
    return <span className="text-xs font-normal text-muted-foreground"> · {label}</span>;
  }
  return <span className="text-muted-foreground text-xs font-normal"> · {label}</span>;
}

/**
 * Shown when the Lead Quality dropdown is locked because the lead's
 * originating Workspace table is not selected for Meta CRM events.
 * The badge stays visible; selection is disabled. The dropdown
 * itself stays viewable so every option + delivery state can be
 * inspected — nothing can be picked, saved, or sent.
 */
export const CRM_TABLE_LOCKED_MESSAGE =
  "Lead Quality is read-only because this Workspace table is not selected for Meta CRM events. Enable this table in CRM Integration settings to edit Lead Quality.";

/**
 * Short in-dropdown note for locked Lead Quality cells (viewable,
 * not selectable). Display-only; the save/send paths stay untouched.
 */
export const CRM_TABLE_READONLY_DROPDOWN_NOTE =
  "Read-only: This Workspace table is not enabled for Meta CRM events.";

/**
 * Hover explanation for each disabled Lead Quality option in a
 * locked cell. Display-only.
 */
export const CRM_TABLE_READONLY_OPTION_HINT =
  "Enable this Workspace table in CRM Integration settings to edit Lead Quality.";

/**
 * Lead Quality dropdown with per-option delivery states for the
 * CURRENT configured Meta dataset. Fetches the lead's recorded
 * event states when opened (never on table render), refreshes
 * after each save, and re-polls while open if anything is still
 * queued — so Sent/Queued badges track the real ledger across
 * refreshes, tabs, and salespeople.
 *
 * Workspace is the only user-facing entry point for submitting a
 * historical event to a new dataset: clicking an option whose
 * current-dataset status is Not sent looks up the historical sent
 * occurrence (if any) and offers a confirmation dialog. Confirming
 * submits ONLY that occurrence to the current dataset via the
 * audited destination-specific delivery path. The original ledger
 * row is never modified. Selecting an already-sent option never
 * submits. New transitions with no history keep the normal
 * status-save + auto-send path.
 */
function LeadQualitySelect({
  field,
  flowId,
  runId,
  shown,
  saving,
  onPick,
  readOnly,
}: {
  field: WorkspaceField;
  flowId: string;
  runId: string;
  shown: string | null;
  saving: boolean;
  /**
   * Persist the pick; resolves when the save (and its outcome) settles.
   * `previewToken` submits the exact previewed payload (status change
   * confirm path); `withoutSend` forces a send-free save for gated
   * previews. Throws with the server message on failure.
   */
  onPick: (
    value: string | null,
    opts?: { previewToken?: string; withoutSend?: boolean },
  ) => Promise<unknown>;
  /**
   * Locked mode: the originating table is not selected for Meta
   * CRM events. Renders the saved badge plus recorded delivery
   * state with no interactive dropdown — nothing can be selected,
   * saved, or sent from here.
   */
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [states, setStates] = useState<Record<string, string>>({});
  const [optionQuery, setOptionQuery] = useState("");
  const [confirm, setConfirm] = useState<null | {
    /** replay: historical occurrence → new dataset. first: first delivery. transition: unsaved status change. */
    mode: "replay" | "first" | "transition";
    value: string;
    eventName: string;
    originalEventId: string | null;
    fromQuality: string | null;
    toQuality: string | null;
    eventTime: string | null;
    metaLeadId: string | null;
    leadName: string | null;
    tableName: string | null;
    originalDatasetId: string | null;
    destinationDatasetId: string;
    /** Signed preview token binding the exact payload below. */
    previewToken: string | null;
    /** Pretty-printed EXACT wire JSON (null when preparation failed). */
    requestBodyJson: string | null;
    payloadHash: string | null;
    deliveryType: string;
    occurrenceIso: string | null;
    /** Preparation failure (confirm is disabled until retried). */
    payloadError: string | null;
    /** True while the exact payload is being prepared. */
    preparing: boolean;
  }>(null);
  const [activating, setActivating] = useState(false);
  const [sending, setSending] = useState(false);
  const activatingRef = useRef(false);
  /** Guards late prepare responses after cancel/retry. */
  const prepareSeqRef = useRef(0);

  const fetchStates = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/integrations/meta-crm/lead-events?flow_id=${encodeURIComponent(flowId)}&run_id=${encodeURIComponent(runId)}`,
        { cache: "no-store" },
      );
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        events?: Array<{ eventName: string; status: string }>;
      } | null;
      if (!res.ok || !body?.ok) return;
      const map: Record<string, string> = {};
      for (const e of body.events ?? []) {
        if (typeof e.eventName === "string" && e.eventName !== "") map[e.eventName] = e.status;
      }
      setStates(map);
    } catch {
      // Badges stay empty; the save path still enforces + reports.
    }
  }, [flowId, runId]);

  const hasPending = Object.values(states).some((s) => s === "pending");
  useEffect(() => {
    if (!open || !hasPending) return;
    // Subscription-style refresh while queued work may still land;
    // stops on close (cleanup) or once nothing is pending.
    const t = window.setInterval(() => {
      void fetchStates();
    }, 5000);
    return () => window.clearInterval(t);
  }, [open, hasPending, fetchStates]);

  const selectedChip = shown ? getSelectChip(field.name, shown) : null;
  const selectedEvent = shown ? leadQualityToEvent(shown) : null;

  // Locked mode: badge + recorded delivery state is fetched on
  // mount (the popup is unmounted while closed, so open-time
  // fetch below would otherwise leave the badge empty).
  // Read-only: no save path is reachable from here.
  useEffect(() => {
    if (!readOnly) return;
    // Intentional mount fetch (mirrors the open-trigger fetch
    // below): locked cells never opened before, so badges would
    // otherwise never load.
    void fetchStates();
  }, [readOnly, fetchStates]);

  // Lead Quality dropdown offers Lead, Qualified and Junk, in
  // order (Interested and Booked are hidden from the menu —
  // presentation only, no database rewrite). Stored values outside
  // the menu (e.g. a saved Interested) still render via chips with
  // their delivery badges; they are just not offered as selectable
  // options. Historical stored values (e.g. "Interested Lead")
  // likewise render but are never selectable.
  const fieldOptions = isLeadQualityField(field)
    ? [...LEAD_QUALITY_DROPDOWN_OPTIONS]
    : (field.options ?? []);
  const showOptionSearch = fieldOptions.length > OPTION_SEARCH_THRESHOLD;
  const visibleOptions = showOptionSearch
    ? filterCellOptions(
        fieldOptions.map((o) => ({ value: o, label: o })),
        optionQuery,
      )
    : fieldOptions.map((o) => ({ value: o, label: o }));

  /**
   * Single entry point for every Lead Quality activation — mouse,
   * touch, or keyboard. Uses an explicit click/item handler (not
   * onValueChange alone) so clicking the already-selected Not sent
   * option still initiates submission. Guarded so one click can
   * never create two submissions.
   *
   * No submission proceeds without the user seeing the complete
   * backend-generated payload: same-value picks prepare via
   * workspace-origin (replay / first delivery), different-value
   * picks via the transition preview; confirming submits the
   * EXACT previewed bytes through the signed preview token.
   * Cancel writes nothing and sends nothing.
   */
  async function handleActivate(value: string): Promise<void> {
    if (activatingRef.current || sending || saving) return;
    if (confirm) return;
    if (value === "__clear__") {
      await onPick(null);
      void fetchStates();
      return;
    }
    const eventName = leadQualityToEvent(value);
    if (!eventName) {
      await onPick(value);
      void fetchStates();
      return;
    }
    // A different value is a genuine transition: prepare the exact
    // payload for the unsaved candidate BEFORE anything is saved.
    // (Same-value picks fall through to the workspace-origin
    // delivery-state lookup below.)
    if (value !== shown) {
      await handleTransitionPick(value, eventName);
      return;
    }
    const current = states[eventName];
    if (current === "sent") {
      toast.info("Already sent to the current dataset.");
      return;
    }
    if (current === "pending") {
      toast.info("Already queued for the current dataset.");
      return;
    }
    activatingRef.current = true;
    setActivating(true);
    try {
      const res = await fetch(
        `/api/integrations/meta-crm/workspace-origin?flow_id=${encodeURIComponent(flowId)}&run_id=${encodeURIComponent(runId)}&event_name=${encodeURIComponent(eventName)}`,
        { cache: "no-store" },
      );
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        eligible?: boolean;
        reason?: string | null;
        message?: string;
        info?: {
          originalEventId: string;
          eventName: string;
          fromQuality: string;
          toQuality: string;
          eventTime: string;
          metaLeadId: string;
          leadName: string | null;
          tableName: string | null;
          originalDatasetId: string;
          destinationDatasetId: string;
          payloadPreview?: {
            requestBody: CrmRequestBody;
            payloadHash: string;
            previewToken: string;
            deliveryType: string;
            eventTime: number;
            expiresAt: number;
          } | null;
        } | null;
        firstSend?: {
          eventName: string;
          metaLeadId: string;
          leadName: string | null;
          tableName: string | null;
          destinationDatasetId: string;
          occurrenceTimeIso?: string | null;
          payloadPreview?: {
            requestBody: CrmRequestBody;
            payloadHash: string;
            previewToken: string;
            deliveryType: string;
            eventTime: number;
            expiresAt: number;
          } | null;
        } | null;
        error?: string;
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(
          typeof body?.error === "string" && body.error
            ? body.error
            : `Could not check delivery status (${res.status}).`,
        );
      }
      if (body.eligible && body.info) {
        const preview = body.info.payloadPreview ?? null;
        setConfirm({
          mode: "replay",
          value,
          eventName,
          originalEventId: body.info.originalEventId,
          fromQuality: body.info.fromQuality,
          toQuality: body.info.toQuality,
          eventTime: body.info.eventTime,
          metaLeadId: body.info.metaLeadId,
          leadName: body.info.leadName,
          tableName: body.info.tableName,
          originalDatasetId: body.info.originalDatasetId,
          destinationDatasetId: body.info.destinationDatasetId,
          previewToken: preview?.previewToken ?? null,
          requestBodyJson: preview ? prettyWireJson(preview.requestBody) : null,
          payloadHash: preview?.payloadHash ?? null,
          deliveryType: preview?.deliveryType ?? "Cross-dataset delivery",
          occurrenceIso: body.info.eventTime ?? null,
          payloadError: preview ? null : "The exact payload could not be prepared. Retry the preview.",
          preparing: false,
        });
        return;
      }
      const reason = body.reason ?? null;
      if (reason === "already_sent") {
        toast.info("Already sent to the current dataset.");
        void fetchStates();
        return;
      }
      if (reason === "already_queued") {
        toast.info("Already queued for the current dataset.");
        void fetchStates();
        return;
      }
      if (reason === "no_history") {
        // No previous occurrence for this event. A different
        // option keeps the normal transition path (the save
        // creates the first record). The already-selected option
        // has no transition to save, so offer an explicit
        // first-time delivery instead of blocking with a toast.
        if (value === shown && body.firstSend) {
          const preview = body.firstSend.payloadPreview ?? null;
          setConfirm({
            mode: "first",
            value,
            eventName,
            originalEventId: null,
            fromQuality: null,
            toQuality: null,
            eventTime: null,
            metaLeadId: body.firstSend.metaLeadId,
            leadName: body.firstSend.leadName,
            tableName: body.firstSend.tableName,
            originalDatasetId: null,
            destinationDatasetId: body.firstSend.destinationDatasetId,
            previewToken: preview?.previewToken ?? null,
            requestBodyJson: preview ? prettyWireJson(preview.requestBody) : null,
            payloadHash: preview?.payloadHash ?? null,
            deliveryType: preview?.deliveryType ?? "First delivery",
            occurrenceIso: body.firstSend.occurrenceTimeIso ?? null,
            payloadError: preview ? null : "The exact payload could not be prepared. Retry the preview.",
            preparing: false,
          });
          return;
        }
        if (value === shown) {
          toast.info("No previous delivery exists for this event.");
          return;
        }
        await onPick(value);
        void fetchStates();
        return;
      }
      // Gated states (disabled, table not selected, no token, no
      // Meta lead, …): preserve the existing save behavior for
      // genuine transitions so the status still saves and the
      // server reports the gate; same-value picks do nothing.
      if (value !== shown) {
        await onPick(value);
        void fetchStates();
      } else {
        toast.info(
          typeof body.message === "string" && body.message
            ? body.message
            : "This event cannot be sent right now.",
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not check delivery status.");
    } finally {
      activatingRef.current = false;
      setActivating(false);
    }
  }

  /**
   * Different-value pick: fetch the exact-payload transition
   * preview for the unsaved candidate. Sendable → confirmation
   * dialog (confirm saves + submits the exact bytes atomically).
   * Not sendable (gated/unmapped) → plain save without any send,
   * surfacing the gate message.
   */
  async function handleTransitionPick(value: string, eventName: string): Promise<void> {
    activatingRef.current = true;
    setActivating(true);
    // Open the dialog immediately in its loading state so the
    // exact-payload preparation is visible; a late response after
    // cancel/retry is ignored via the sequence guard.
    const seq = ++prepareSeqRef.current;
    setConfirm({
      mode: "transition",
      value,
      eventName,
      originalEventId: null,
      fromQuality: null,
      toQuality: null,
      eventTime: null,
      metaLeadId: null,
      leadName: null,
      tableName: null,
      originalDatasetId: null,
      destinationDatasetId: "",
      previewToken: null,
      requestBodyJson: null,
      payloadHash: null,
      deliveryType: "Status change",
      occurrenceIso: null,
      payloadError: null,
      preparing: true,
    });
    try {
      const res = await fetch(
        `/api/integrations/meta-crm/preview?flow_id=${encodeURIComponent(flowId)}&run_id=${encodeURIComponent(runId)}&to_quality=${encodeURIComponent(value)}`,
        { cache: "no-store" },
      );
      if (prepareSeqRef.current !== seq) return;
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        preview?: {
          sendable?: boolean;
          reason?: string | null;
          message?: string;
          eventName?: string | null;
          datasetId?: string | null;
          metaLeadId?: string | null;
          occurrenceTimeIso?: string | null;
          status?: string;
          stored?: string | null;
          requestBody?: CrmRequestBody | null;
          previewToken?: string | null;
          payloadHash?: string | null;
          deliveryType?: string | null;
          expiresAt?: number | null;
        } | null;
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(
          typeof body?.error === "string" && body.error
            ? body.error
            : `Could not prepare the payload preview (${res.status}).`,
        );
      }
      const preview = body.preview ?? null;
      if (!preview?.sendable || !preview.requestBody || !preview.previewToken) {
        // Gated (disabled, table not selected, no token, no Meta
        // lead, unmapped): keep the status save send-free and
        // report the gate — nothing is ever submitted.
        if (prepareSeqRef.current === seq) setConfirm(null);
        await onPick(value, { withoutSend: true });
        toast.info(
          typeof preview?.message === "string" && preview.message !== ""
            ? preview.message
            : "Status saved. This event cannot be sent right now.",
        );
        void fetchStates();
        return;
      }
      if (prepareSeqRef.current !== seq) return;
      setConfirm({
        mode: "transition",
        value,
        eventName,
        originalEventId: null,
        fromQuality: preview.stored ?? null,
        toQuality: preview.status ?? value,
        eventTime: preview.occurrenceTimeIso ?? null,
        metaLeadId: preview.metaLeadId ?? null,
        leadName: null,
        tableName: null,
        originalDatasetId: null,
        destinationDatasetId: preview.datasetId ?? "",
        previewToken: preview.previewToken,
        requestBodyJson: prettyWireJson(preview.requestBody),
        payloadHash: preview.payloadHash ?? null,
        deliveryType: preview.deliveryType ?? "Status change",
        occurrenceIso: preview.occurrenceTimeIso ?? null,
        payloadError: null,
        preparing: false,
      });
    } catch (err) {
      if (prepareSeqRef.current === seq) {
        // Keep the dialog open on its error state: the user can
        // retry the preview or cancel (zero writes either way).
        setConfirm((c) =>
          c && c.mode === "transition" && c.preparing
            ? {
                ...c,
                preparing: false,
                payloadError:
                  err instanceof Error ? err.message : "Could not prepare the payload preview.",
              }
            : c,
        );
      } else {
        toast.error(err instanceof Error ? err.message : "Could not prepare the payload preview.");
      }
    } finally {
      activatingRef.current = false;
      setActivating(false);
    }
  }

  function handleRetryPreview(): void {
    if (!confirm || sending) return;
    const { value, eventName, mode } = confirm;
    prepareSeqRef.current += 1;
    setConfirm(null);
    if (mode === "transition") {
      void handleTransitionPick(value, eventName);
    } else {
      void handleActivate(value);
    }
  }

  async function handleConfirmSend(): Promise<void> {
    if (!confirm || sending) return;
    // The payload preview is mandatory: without prepared exact
    // bytes there is nothing to confirm.
    if (!confirm.previewToken || !confirm.requestBodyJson) {
      toast.error(
        confirm.payloadError ??
          "The exact payload could not be prepared. Close and retry the preview.",
      );
      return;
    }
    // A stale/expired preview (409/410) never submits: refresh the
    // dialog in place with a fresh backend preview instead.
    async function refreshAfterStale(): Promise<void> {
      toast.info("The preview changed — preparing a fresh payload preview.");
      const { value, eventName, mode } = confirm as NonNullable<typeof confirm>;
      prepareSeqRef.current += 1;
      setConfirm(null);
      activatingRef.current = false;
      if (mode === "transition") {
        await handleTransitionPick(value, eventName);
      } else {
        await handleActivate(value);
      }
    }
    setSending(true);
    try {
      if (confirm.mode === "first") {
        // First-time delivery (no previous record anywhere): one
        // new ledger row for the current dataset. The backend
        // re-checks duplicates atomically; Meta stays async.
        const res = await fetch("/api/integrations/meta-crm/workspace-send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            flow_id: flowId,
            run_id: runId,
            event_name: confirm.eventName,
            display_value: confirm.value,
            preview_token: confirm.previewToken,
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          queued?: boolean;
          already?: boolean;
          deliveryStatus?: string;
          kind?: string;
          deduplicated?: boolean;
          reason?: string;
          error?: string;
        };
        if (!res.ok || !json.ok) {
          const reason = typeof json.reason === "string" ? json.reason : "";
          if (res.status === 409 || res.status === 410 || reason === "stale_preview") {
            await refreshAfterStale();
            return;
          }
          throw new Error(
            typeof json.error === "string" && json.error
              ? json.error
              : `Submission failed (${res.status}).`,
          );
        }
        if (json.already) {
          const status = typeof json.deliveryStatus === "string" ? json.deliveryStatus : "";
          if (status === "sent") toast.info("Already sent to the current dataset.");
          else if (status === "pending") toast.info("Already queued for the current dataset.");
          else toast.info(`Already recorded for the current dataset (${status || "recorded"}).`);
        } else if (json.deduplicated) {
          toast.success("Already queued for the current dataset.");
        } else {
          toast.success("Event queued for delivery to Meta.");
        }
        setConfirm(null);
        void fetchStates();
        return;
      }
      if (confirm.mode === "transition") {
        // Status change: the save + enqueue happen atomically on
        // the server, bound to the previewed bytes. A 409 means
        // the world moved — refresh the preview in place when
        // possible instead of submitting stale bytes.
        try {
          await onPick(confirm.value, { previewToken: confirm.previewToken });
        } catch (err) {
          if (err instanceof Error && /preview changed|fresh preview/i.test(err.message)) {
            toast.info("The preview changed — preparing a fresh payload preview.");
            setConfirm(null);
            await handleTransitionPick(confirm.value, confirm.eventName);
            return;
          }
          throw err;
        }
        setConfirm(null);
        void fetchStates();
        return;
      }
      const res = await fetch("/api/integrations/meta-crm/replays", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          original_event_id: confirm.originalEventId,
          preview_token: confirm.previewToken,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        queued?: boolean;
        deduplicated?: boolean;
        reason?: string;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        const reason = typeof json.reason === "string" ? json.reason : "";
        if (res.status === 409 || res.status === 410 || reason === "stale_preview") {
          await refreshAfterStale();
          return;
        }
        throw new Error(
          typeof json.error === "string" && json.error
            ? json.error
            : `Submission failed (${res.status}).`,
        );
      }
      toast.success(
        json.deduplicated
          ? "Already queued for the current dataset."
          : "Event queued for delivery to Meta.",
      );
      setConfirm(null);
      void fetchStates();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Submission failed.");
    } finally {
      setSending(false);
    }
  }

  if (readOnly) {
    // View-only dropdown: badge stays visible and clicking it
    // opens the popup. Every option (including Clear) is
    // listed with its delivery badge but disabled, so nothing can
    // be picked via mouse, touch, or keyboard — onValueChange is
    // additionally guarded and no save/send path is reachable.
    // Eligibility still comes from the row's originating flow id
    // (the caller's crmLocked), never the combined view.
    return (
      <span onClick={(e) => e.stopPropagation()}>
        <Select
          value={shown ?? ""}
          onValueChange={() => {
            // No-op: all options are disabled; this guards against
            // any programmatic/keyboard activation reaching save.
          }}
          onOpenChange={(o) => {
            setOpen(o);
            if (o) {
              // Fetch on open (event-driven): the popup is
              // unmounted while closed, so there is nothing to
              // badge otherwise.
              void fetchStates();
            } else {
              setOptionQuery("");
            }
          }}
        >
          <SelectTrigger
            className="h-8 w-full min-w-28 border-transparent bg-transparent px-1 text-[13px] hover:border-border data-[state=open]:border-border [&>svg]:hidden"
            aria-label={`${field.name} value (read-only)`}
            title={CRM_TABLE_LOCKED_MESSAGE}
          >
            <SelectValue placeholder="">
              {shown == null || shown === "" ? undefined : (
                <span className="inline-flex items-center gap-1.5">
                  {selectedChip ? (
                    <SelectChipView chip={selectedChip}>{shown}</SelectChipView>
                  ) : (
                    shown
                  )}
                  {selectedEvent && selectedEvent in states
                    ? deliverySuffix(states[selectedEvent])
                    : null}
                </span>
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent className="w-max min-w-56 max-w-[min(22rem,calc(100vw-2rem))] [&_[data-slot=select-item-text]]:break-words [&_[data-slot=select-item-text]]:whitespace-normal [&_[data-slot=select-item-text]]:flex-wrap">
            <div
              className="px-2.5 py-1.5 text-xs text-muted-foreground"
              role="note"
              aria-label={CRM_TABLE_READONLY_DROPDOWN_NOTE}
            >
              {CRM_TABLE_READONLY_DROPDOWN_NOTE}
            </div>
            <SelectItem value="__clear__" disabled title={CRM_TABLE_READONLY_OPTION_HINT}>
              <span className="text-muted-foreground">Clear</span>
            </SelectItem>
            {showOptionSearch && (
              <OptionSearchBox
                query={optionQuery}
                onQuery={setOptionQuery}
                fieldName={field.name}
              />
            )}
            {visibleOptions.map((o) => {
              const chip = getSelectChip(field.name, o.value);
              const eventName = leadQualityToEvent(o.value);
              return (
                <SelectItem
                  key={o.value}
                  value={o.value}
                  disabled
                  title={CRM_TABLE_READONLY_OPTION_HINT}
                  aria-label={`${o.label}. ${CRM_TABLE_READONLY_OPTION_HINT}`}
                >
                  {chip ? <SelectChipView chip={chip}>{o.label}</SelectChipView> : o.label}
                  {eventName ? deliverySuffix(states[eventName]) : null}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </span>
    );
  }

  return (
    <>
      <span onClick={(e) => e.stopPropagation()}>
        <Select
          value={shown ?? ""}
          disabled={saving || activating || sending}
          onValueChange={(v) => {
            void handleActivate(typeof v === "string" ? v : "__clear__");
          }}
          onOpenChange={(o) => {
            setOpen(o);
            if (o) {
              // Fetch on open (event-driven): the popup is unmounted
              // while closed, so there is nothing to badge otherwise.
              void fetchStates();
            } else {
              setOptionQuery("");
            }
          }}
        >
          <SelectTrigger className={SELECT_CELL_TRIGGER_CLASS}>
            <SelectValue placeholder="">
              {shown == null || shown === "" ? undefined : selectedChip ? (
                <SelectChipView chip={selectedChip}>{shown}</SelectChipView>
              ) : (
                shown
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent
            className="w-max min-w-56 max-w-[min(22rem,calc(100vw-2rem))] [&_[data-slot=select-item-text]]:break-words [&_[data-slot=select-item-text]]:whitespace-normal [&_[data-slot=select-item-text]]:flex-wrap"
          >
            <SelectItem
              value="__clear__"
              onClick={(e) => {
                e.stopPropagation();
                void handleActivate("__clear__");
              }}
            >
              <span className="text-muted-foreground">Clear</span>
            </SelectItem>
            {showOptionSearch && (
              <OptionSearchBox
                query={optionQuery}
                onQuery={setOptionQuery}
                fieldName={field.name}
              />
            )}
            {visibleOptions.map((o) => {
              const chip = getSelectChip(field.name, o.value);
              const eventName = leadQualityToEvent(o.value);
              return (
                <SelectItem
                  key={o.value}
                  value={o.value}
                  onClick={(e) => {
                    // Item-level activation so the already-selected
                    // Not sent option still submits (onValueChange
                    // does not fire for the current value).
                    // Guarded by handleActivate — one click, one
                    // submission even when both handlers fire.
                    e.stopPropagation();
                    void handleActivate(o.value);
                  }}
                >
                  {chip ? <SelectChipView chip={chip}>{o.label}</SelectChipView> : o.label}
                  {eventName ? deliverySuffix(states[eventName]) : null}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </span>

      <MetaPayloadDialog
        open={confirm !== null}
        loading={confirm?.preparing ?? false}
        loadError={confirm && !confirm.preparing ? (confirm.payloadError ?? null) : null}
        delivery={
          confirm && !confirm.preparing
            ? {
                deliveryType: confirm.deliveryType,
                eventName: confirm.eventName,
                leadName: confirm.leadName,
                tableName: confirm.tableName,
                metaLeadId: confirm.metaLeadId,
                occurrenceIso: confirm.occurrenceIso,
                sourceDatasetId: confirm.originalDatasetId,
                destinationDatasetId: confirm.destinationDatasetId,
                endpoint: confirm.destinationDatasetId
                  ? `POST ${buildCrmEventsUrl(confirm.destinationDatasetId)}`
                  : "",
                payloadHash: confirm.payloadHash ?? "",
              }
            : null
        }
        requestBodyJson={confirm && !confirm.preparing ? (confirm.requestBodyJson ?? null) : null}
        sending={sending}
        onCancel={() => {
          if (sending) return;
          prepareSeqRef.current += 1;
          setConfirm(null);
        }}
        onConfirm={() => void handleConfirmSend()}
        onRetryPreview={confirm && !confirm.preparing && confirm.payloadError ? handleRetryPreview : undefined}
        note={
          confirm?.mode === "first"
            ? "Only this event will be submitted to the destination dataset as a new delivery."
            : confirm?.mode === "transition"
              ? "Confirming saves the new status and submits exactly the payload above to the destination dataset."
              : "Only this event will be submitted to the destination dataset. The original delivery record stays unchanged."
        }
      />
    </>
  );
}

function formatDisplay(field: WorkspaceField, stored: string | null): string {
  // Type/Stage business defaults (Fresh / New Lead) resolve here,
  // after the stored value and the field's own default_value, so
  // empty cells display/select the default while saved picks
  // always win — and nothing is ever written back.
  const shown =
    displayWorkspaceValue(field, stored) ?? defaultBusinessValue(field);
  // Empty cells render BLANK (never a dash placeholder) —
  // display-only; the stored value is untouched.
  if (shown === null || shown === "") return "";
  switch (field.field_type) {
    case "currency": {
      const n = Number(shown);
      if (!Number.isFinite(n)) return shown;
      try {
        return formatWorkspaceCurrency(n, resolveWorkspaceCurrency(field));
      } catch {
        return shown;
      }
    }
    case "date": {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(shown);
      if (!m) return shown;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return Number.isNaN(d.getTime())
        ? shown
        : d.toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
            year: "numeric",
          });
    }
    case "datetime": {
      const t = Date.parse(shown);
      if (Number.isNaN(t)) return shown;
      return new Date(t).toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    case "multi_select":
      return parseMultiSelectValue(shown).join(", ");
    case "checkbox":
      return shown === "true" ? "Yes" : "No";
    default:
      return shown;
  }
}

/**
 * Native editor input type for one workspace field type. Text-like
 * fields edit as text, dates use the native date affordance —
 * never a generic select chevron.
 */
export function editorInputType(
  field_type: WorkspaceField["field_type"],
): "date" | "datetime-local" | "number" | "text" {
  if (field_type === "date") return "date";
  if (field_type === "datetime") return "datetime-local";
  if (field_type === "number" || field_type === "currency") return "number";
  return "text";
}

/**
 * One editable custom cell. Click to edit inline with a type-aware
 * editor; saves server-side on commit (blur/Enter/select). Flow
 * answers are never touched — only workspace_values rows.
 */
export function CustomCell({
  flowId,
  runId,
  field,
  stored,
  canEdit,
  onSaved,
  onEditIntercept,
  saveAssignee,
  twoLineClamp = false,
  members,
  crmAllowedFlowIds,
}: {
  flowId: string;
  runId: string;
  field: WorkspaceField;
  stored: string | null | undefined;
  canEdit: boolean;
  onSaved: (fieldId: string, runId: string, value: string | null) => void;
  /**
   * Optional click interceptor: when provided, clicking the cell
   * calls this instead of entering inline edit mode (used for the
   * Meta follow-up cell, which opens the single Schedule dialog).
   * Absent everywhere else: default editing is untouched.
   */
  onEditIntercept?: () => void;
  /**
   * Optional save override for the "Assigned To" column only.
   * When provided (Meta Lead Ads Tables route manual assignment
   * through the audited endpoint), it receives the raw value and
   * resolves the stored value — or throws with the error message.
   * Absent everywhere else: the generic workspace-values save runs
   * untouched, so Flow Tables behave exactly as before.
   */
  saveAssignee?: (raw: unknown) => Promise<string | null>;
  /**
   * Two-line visual clamp for the text trigger (Customer
   * Response / Next Action cells): up to 2 wrapped lines with
   * an ellipsis instead of single-line truncation. Visual only
   * — stored values, saves, and the editing popover are
   * untouched. Defaults to false; ignored for non-text types.
   */
  twoLineClamp?: boolean;
  /**
   * Live account roster for the "Assigned To" column (same data as
   * Settings → Team Members via GET /api/account/members).
   * Ignored for every other column. Empty/omitted renders the
   * stored value as-is (preserved) with Clear + Unassigned still
   * available.
   */
  members?: readonly AssigneeMember[];
  /**
   * CRM-eligible Workspace table ids (Settings → Meta → CRM
   * Integration → Select Workspace Tables). Null/omitted =
   * unrestricted (never configured): everything stays editable.
   * An explicit list locks the Lead Quality dropdown for rows
   * whose originating flow id is absent — badge stays visible,
   * selection is disabled. Other columns ignore this entirely.
   */
  crmAllowedFlowIds?: string[] | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [optionQuery, setOptionQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  async function save(
    raw: unknown,
    opts?: { triggerCrmEvent?: boolean; previewToken?: string; withoutSend?: boolean },
  ): Promise<boolean> {
    setSaving(true);
    try {
      let stored: string | null;
      if (isAssigneeField(field) && saveAssignee) {
        // Meta Lead Ads Tables only: the caller persists through the
        // audited manual-assignment endpoint (write + history in one
        // step). Any other column — and every Flow Table — uses the
        // generic path below.
        stored = await saveAssignee(raw);
      } else {
        const res = await fetch(`/api/flows/${flowId}/workspace-values`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            field_id: field.id,
            flow_run_id: runId,
            value: raw,
            // Explicit Lead Quality dropdown selection with a
            // verified preview token: the server saves the status
            // AND submits the exact previewed payload (deduped by
            // the ledger). Without a token the save stays
            // send-free — no submission without a payload preview.
            ...(opts?.previewToken ? { triggerCrmEvent: true, preview_token: opts.previewToken } : {}),
          }),
        });
        const json = (await res.json().catch(() => null)) as {
          error?: string;
          reason?: string;
          code?: string;
          value?: string | null;
          crmEvent?: {
            state: "queued" | "duplicate" | "blocked";
            eventName?: string;
            deliveryStatus?: string;
            reason?: string;
            message?: string;
          } | null;
        } | null;
        if (!res.ok) {
          // Stale preview (409): let the confirm flow refresh the
          // preview in place instead of swallowing it as a toast.
          if (res.status === 409) {
            throw new Error(
              typeof json?.error === "string" && json.error !== ""
                ? json.error
                : "The preview changed. Review the fresh preview and send again.",
            );
          }
          throw new Error(json?.error ?? "Could not save the value.");
        }
        stored = json?.value ?? null;
        // Surface the send outcome (status itself is already
        // saved above; these toasts never block it). A blocked
        // preview_required send is guidance, not a failure: the
        // edit is preserved and the payload dialog completes it.
        const crm = json?.crmEvent ?? null;
        if (crm?.state === "queued") {
          toast.success(crm.message || "Event queued for delivery to Meta.");
        } else if (crm?.state === "duplicate") {
          if (crm.deliveryStatus === "sent") toast.warning(crm.message || "Already sent to Meta.");
          else toast.info(crm.message || "Already recorded — no duplicate event was created.");
        } else if (crm?.state === "blocked" && crm.message) {
          if (crm.reason === "preview_required") toast.info(crm.message);
          else toast.error(crm.message);
        }
      }
      onSaved(field.id, runId, stored);
      setEditing(false);
      return true;
    } catch (err) {
      // Stale preview (409): propagate to the confirm flow so it
      // can refresh the preview in place instead of toasting.
      if (err instanceof Error && /preview changed|fresh preview/i.test(err.message)) {
        throw err;
      }
      toast.error(err instanceof Error ? err.message : "Could not save the value.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  const shown =
    displayWorkspaceValue(field, stored ?? null) ?? defaultBusinessValue(field);

  // CRM table gate: the Lead Quality dropdown is read-only for rows
  // whose originating table is absent from an explicit CRM table
  // selection. Null/omitted = unrestricted (never configured), so
  // only an explicit allowlist can lock a cell. Other columns
  // ignore this entirely. (Backend enforces the same rule on
  // send; this only removes the UI affordance.)
  const crmLocked =
    isLeadQualityField(field) &&
    crmAllowedFlowIds != null &&
    !crmAllowedFlowIds.includes(flowId);

  // "Assigned To" is dynamic: Clear + Unassigned + the live account
  // roster (Settings → Team Members via /api/account/members).
  // Stored value is the stable member user_id; the name resolves at
  // render so renames propagate and new teammates appear with no
  // code change. Unknown stored values (legacy display strings or
  // removed members) render as-is and are never rewritten here.
  if (isAssigneeField(field)) {
    const roster = members ?? [];
    const rosterIds = roster.map((m) => m.user_id);
    const base = shown;
    const display = resolveAssigneeDisplay(base, roster);
    // Member chips: deterministic per member within the live
    // roster (never hardcoded); Unassigned takes the ONLY gray
    // chip; Clear stays plain; legacy/removed values stay plain.
    const assigneeChip =
      base === ASSIGNED_TO_UNASSIGNED
        ? UNASSIGNED_CHIP
        : base
          ? assigneeChipFor(base.trim(), rosterIds)
          : null;
    if (!canEdit) {
      if (display == null || display === "") return <span></span>;
      return assigneeChip ? (
        <SelectChipView chip={assigneeChip}>{display}</SelectChipView>
      ) : (
        <span>{display}</span>
      );
    }
    const options = buildAssigneeOptions(roster, base);
    const searchableAssignee = options.filter((o) => o.kind !== "clear");
    const showAssigneeSearch =
      searchableAssignee.length > OPTION_SEARCH_THRESHOLD;
    const visibleAssignee = showAssigneeSearch
      ? filterCellOptions(searchableAssignee, optionQuery)
      : searchableAssignee;
    return (
      <span onClick={(e) => e.stopPropagation()}>
        <Select
          value={base ?? ""}
          disabled={saving}
          onValueChange={(v) =>
            save(v === ASSIGNED_TO_CLEAR_SENTINEL ? null : v)
          }
          onOpenChange={(o) => {
            if (!o) setOptionQuery("");
          }}
        >
          <SelectTrigger
            className={SELECT_CELL_TRIGGER_CLASS}
            aria-label={`${field.name} value`}
          >
            <SelectValue placeholder="">
              {display == null ? undefined : assigneeChip ? (
                <SelectChipView chip={assigneeChip}>{display}</SelectChipView>
              ) : (
                display
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {options
              .filter((o) => o.kind === "clear")
              .map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  <span className="text-muted-foreground">Clear</span>
                </SelectItem>
              ))}
            {showAssigneeSearch && (
              <OptionSearchBox
                query={optionQuery}
                onQuery={setOptionQuery}
                fieldName={field.name}
              />
            )}
            {visibleAssignee.map((o) => {
              const optionChip =
                o.kind === "unassigned"
                  ? UNASSIGNED_CHIP
                  : o.kind === "member"
                    ? assigneeChipFor(o.value, rosterIds)
                    : null;
              return (
                <SelectItem key={`${o.kind}:${o.value}`} value={o.value}>
                  {optionChip ? (
                    <SelectChipView chip={optionChip}>{o.label}</SelectChipView>
                  ) : (
                    o.label
                  )}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </span>
    );
  }

  if (!canEdit) {
    if (field.field_type === "url" && shown) {
      return (
        <a
          href={shown}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline"
          onClick={(e) => e.stopPropagation()}
        >
          {formatDisplay(field, stored ?? null)}
        </a>
      );
    }
    if (field.field_type === "single_select" && !isAssigneeField(field)) {
      const text = formatDisplay(field, stored ?? null);
      const chip = shown ? getSelectChip(field.name, shown) : null;
      if (text !== "" && chip) {
        return <SelectChipView chip={chip}>{text}</SelectChipView>;
      }
      return <span>{text}</span>;
    }
    // Plain text cells (no edit rights): same read surface as the
    // editable popover so long values stay comfortably readable.
    if (field.field_type === "text") {
      return (
        <TextCellPopover
          fieldLabel={field.name}
          value={shown ?? ""}
          editable={false}
          twoLineClamp={twoLineClamp}
        />
      );
    }
    return <span>{formatDisplay(field, stored ?? null)}</span>;
  }

  // Checkbox + single-select commit immediately, no edit mode.
  if (field.field_type === "checkbox") {
    return (
      <span className="inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
        <Checkbox
          checked={shown === "true"}
          disabled={saving}
          onCheckedChange={(v) => save(v === true)}
          aria-label={`${field.name} value`}
        />
        {saving && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
      </span>
    );
  }

  if (field.field_type === "single_select") {
    // Lead Quality dropdown: per-option delivery badges from the
    // recorded ledger (fetched on open, refreshed after saves and
    // while queued). Every submission first shows the complete
    // backend-generated payload for confirmation; confirming a
    // status change saves it AND submits the exact previewed bytes
    // (deduped server-side). Plain/gated saves never submit. Other
    // single-selects keep the plain save path below.
    if (isLeadQualityField(field)) {
      return (
        <LeadQualitySelect
          field={field}
          flowId={flowId}
          runId={runId}
          shown={shown}
          saving={saving}
          readOnly={crmLocked}
          onPick={(v, opts) =>
            save(v, {
              ...(opts?.previewToken ? { previewToken: opts.previewToken } : {}),
            })
          }
        />
      );
    }
    // Business dropdowns paint Sheets-style chips in both the
    // selected value and every option (same pure mapping, so the
    // two can never disagree). Unknown/legacy values render as
    // plain text; empty cells render blank.
    const selectedChip = shown ? getSelectChip(field.name, shown) : null;
    // Lead Quality single-selects offer the visible dropdown
    // options (Lead, Qualified, Junk — presentation normalization,
    // no DB rewrite). The canonical five stay valid everywhere
    // else (backend validation, Meta mapping, saved values).
    const fieldOptions = isLeadQualityField(field)
      ? [...LEAD_QUALITY_DROPDOWN_OPTIONS]
      : (field.options ?? []);
    const showOptionSearch = fieldOptions.length > OPTION_SEARCH_THRESHOLD;
    const visibleOptions = showOptionSearch
      ? filterCellOptions(
          fieldOptions.map((o) => ({ value: o, label: o })),
          optionQuery,
        )
      : fieldOptions.map((o) => ({ value: o, label: o }));
    return (
      <span onClick={(e) => e.stopPropagation()}>
        <Select
          value={shown ?? ""}
          disabled={saving}
          onValueChange={(v) => save(v === "__clear__" ? null : v)}
          onOpenChange={(o) => {
            if (!o) setOptionQuery("");
          }}
        >
          <SelectTrigger className={SELECT_CELL_TRIGGER_CLASS}>
            <SelectValue placeholder="">
              {shown == null || shown === "" ? undefined : selectedChip ? (
                <SelectChipView chip={selectedChip}>{shown}</SelectChipView>
              ) : (
                shown
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__clear__">
              <span className="text-muted-foreground">Clear</span>
            </SelectItem>
            {showOptionSearch && (
              <OptionSearchBox
                query={optionQuery}
                onQuery={setOptionQuery}
                fieldName={field.name}
              />
            )}
            {visibleOptions.map((o) => {
              const chip = getSelectChip(field.name, o.value);
              return (
                <SelectItem key={o.value} value={o.value}>
                  {chip ? <SelectChipView chip={chip}>{o.label}</SelectChipView> : o.label}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </span>
    );
  }

  if (field.field_type === "multi_select") {
    const picked = parseMultiSelectValue(shown);
    return (
      <span onClick={(e) => e.stopPropagation()}>
        <DropdownMenu>
          <DropdownMenuTrigger
            className={cn(
              "flex h-8 w-full items-center gap-1 rounded-md px-1 text-[13px] transition-colors",
              "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            )}
          >
            <span className="min-w-0 flex-1 truncate text-left">
              {picked.length > 0 ? picked.join(", ") : ""}
            </span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {(field.options ?? []).map((o) => (
              <DropdownMenuCheckboxItem
                key={o}
                checked={picked.includes(o)}
                onCheckedChange={() => {
                  const next = picked.includes(o)
                    ? picked.filter((p) => p !== o)
                    : [...picked, o];
                  save(next);
                }}
                onSelect={(e) => e.preventDefault()}
              >
                {o}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    );
  }

  if (!editing) {
    // Long-text popover editor for plain text fields (Customer
    // Response, Final Remark, notes…): compact truncated trigger →
    // anchored popover with the full multiline value for reading
    // and writing in one surface. Dates, numbers, and URLs keep
    // their existing inline editors below.
    if (field.field_type === "text") {
      return (
        <TextCellPopover
          fieldLabel={field.name}
          value={shown ?? ""}
          editable={canEdit}
          twoLineClamp={twoLineClamp}
          onSave={save}
        />
      );
    }
    const text = formatDisplay(field, stored ?? null);
    if (field.field_type === "url" && shown) {
      return (
        <span className="inline-flex items-center gap-1">
          <a
            href={shown}
            target="_blank"
            rel="noopener noreferrer"
            className="truncate text-primary hover:underline"
            onClick={(e) => e.stopPropagation()}
          >
            {text}
          </a>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (onEditIntercept) {
            onEditIntercept();
            return;
          }
          setDraft(shown ?? "");
          setEditing(true);
        }}
        // Full-cell click target: the button spans the cell width
        // with a minimum select-like height, so clicking ANYWHERE
        // in the cell (value or blank area) enters edit mode —
        // clicks never fall through to the row below. Plain text,
        // no chevron, no pill: only true selects render chevrons
        // (via the shared SelectTrigger).
        className="flex min-h-8 w-full items-center rounded px-1 text-left transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        title="Click to edit"
        aria-label={`${field.name} value`}
      >
        <span className={cn("min-w-0 flex-1 truncate", text === "" && "text-muted-foreground")}>{text}</span>
      </button>
    );
  }

  const inputType = editorInputType(field.field_type);

  return (
    <span
      className="inline-flex items-center gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      <Input
        ref={inputRef}
        type={inputType}
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (!saving) save(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setEditing(false);
        }}
        className="h-8 w-36"
        aria-label={`${field.name} value`}
      />
      {saving ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <Check className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
      )}
      {field.field_type === "url" && shown && (
        <a
          href={shown}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open link"
          className="text-muted-foreground hover:text-foreground"
        >
          <ExternalLink className="h-3 w-3" />
        </a>
      )}
    </span>
  );
}
