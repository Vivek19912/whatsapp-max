'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Check,
  Loader2,
  X,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  displayWorkspaceValue,
  parseMultiSelectValue,
  resolveWorkspaceCurrency,
  type WorkspaceField,
} from '@/lib/flows/workspace-fields';
import {
  ASSIGNED_TO_CLEAR_SENTINEL,
  ASSIGNED_TO_UNASSIGNED,
  buildAssigneeOptions,
  isAssigneeField,
  resolveAssigneeDisplay,
} from '@/lib/flows/workspace-assignee';
import {
  assigneeChipFor,
  getSelectChip,
  UNASSIGNED_CHIP,
} from '@/lib/flows/workspace-select-chips';
import {
  defaultBusinessValue,
  isLeadQualityField,
} from '@/lib/flows/workspace-defaults';
import {
  INITIAL_LEAD_DISPLAY,
  leadQualityToEvent,
} from '@/lib/meta-crm/lead-quality';
import { formatWorkspaceCurrency } from '@/lib/currency';
import {
  CRM_TABLE_READONLY_DROPDOWN_NOTE,
  filterCellOptions,
  LEAD_QUALITY_DROPDOWN_OPTIONS,
  leadQualityDeliveryLabel,
  OPTION_SEARCH_THRESHOLD,
  SelectChipView,
} from '@/components/workspace/custom-cell';
import type { MobileFieldEditor } from '@/components/workspace/workspace-mobile-detail';
import styles from './workspace-mobile-editors.module.css';

// ---------------------------------------------------------------------------
// Mobile field presentation (presentation only — saves reuse the exact
// desktop APIs through saveMobileFieldValue + editor.onSaved).
// ---------------------------------------------------------------------------

export type MobileFieldKind =
  | 'assignee'
  | 'leadQuality'
  | 'single'
  | 'multi'
  | 'checkbox'
  | 'date'
  | 'datetime'
  | 'text'
  | 'number'
  | 'url'
  | 'intercept'
  | 'readonly';

export function getMobileFieldKind(editor: MobileFieldEditor): MobileFieldKind {
  if (!editor.canEdit) return 'readonly';
  if (editor.onEditIntercept) return 'intercept';
  if (isAssigneeField(editor.field)) return 'assignee';
  if (isLeadQualityField(editor.field)) return 'leadQuality';
  switch (editor.field.field_type) {
    case 'single_select':
      return 'single';
    case 'multi_select':
      return 'multi';
    case 'checkbox':
      return 'checkbox';
    case 'date':
      return 'date';
    case 'datetime':
      return 'datetime';
    case 'number':
    case 'currency':
      return 'number';
    case 'url':
      return 'url';
    case 'text':
    default:
      return 'text';
  }
}

function isDropdownKind(kind: MobileFieldKind): boolean {
  return (
    kind === 'assignee' ||
    kind === 'leadQuality' ||
    kind === 'single' ||
    kind === 'multi'
  );
}

export function placeholderFor(
  editor: MobileFieldEditor,
  kind: MobileFieldKind = getMobileFieldKind(editor),
): string {
  if (kind === 'date') return 'Select date';
  if (kind === 'datetime') return 'Select date & time';
  if (isDropdownKind(kind) || kind === 'intercept') return 'Select';
  return 'Enter value';
}

/** Display string for the row (null = empty → placeholder). Mirrors desktop. */
export function formatMobileFieldValue(
  editor: MobileFieldEditor,
  members: readonly { user_id: string; full_name: string | null }[] = [],
): string | null {
  const { field, stored } = editor;
  if (isAssigneeField(field)) {
    const base =
      displayWorkspaceValue(field, stored ?? null) ??
      defaultBusinessValue(field);
    return resolveAssigneeDisplay(base, members) ?? null;
  }
  const shown =
    displayWorkspaceValue(field, stored ?? null) ?? defaultBusinessValue(field);
  if (shown === null || shown === '') return null;
  switch (field.field_type) {
    case 'currency': {
      const n = Number(shown);
      if (!Number.isFinite(n)) return shown;
      try {
        return formatWorkspaceCurrency(n, resolveWorkspaceCurrency(field));
      } catch {
        return shown;
      }
    }
    case 'date': {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(shown);
      if (!m) return shown;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (Number.isNaN(d.getTime())) return shown;
      return d.toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
    }
    case 'datetime': {
      const t = Date.parse(shown);
      if (Number.isNaN(t)) return shown;
      return new Date(t).toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    case 'multi_select':
      return parseMultiSelectValue(shown).join(', ') || null;
    case 'checkbox':
      return shown === 'true' ? 'Yes' : 'No';
    default:
      return shown;
  }
}

/**
 * Desktop-equivalent persistence for mobile sheets: assignee override
 * or PUT /api/flows/:flowId/workspace-values, then the editor's
 * existing onSaved (optimistic update + realtime). Returns true on
 * success. Toasts on failure. No new data path — same API, same body.
 */
export async function saveMobileFieldValue(
  editor: MobileFieldEditor,
  raw: unknown,
): Promise<boolean> {
  try {
    let stored: string | null;
    if (isAssigneeField(editor.field) && editor.saveAssignee) {
      stored = await editor.saveAssignee(raw);
    } else {
      const res = await fetch(
        `/api/flows/${editor.flowId}/workspace-values`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            field_id: editor.field.id,
            flow_run_id: editor.runId,
            value: raw,
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        value?: string | null;
      } | null;
      if (!res.ok) throw new Error(json?.error ?? 'Could not save the value.');
      stored = json?.value ?? null;
    }
    editor.onSaved(editor.field.id, editor.runId, stored);
    return true;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Could not save the value.');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Tappable row: label left, value right, edit affordance right.
// Entire row is a <button> (44px+) when editable; plain div when readonly.
// ---------------------------------------------------------------------------

export function MobileFieldRow({
  editor,
  members,
  onOpen,
  saving,
  leadingIcon,
  emptyText,
}: {
  editor: MobileFieldEditor;
  members: readonly { user_id: string; full_name: string | null }[];
  onOpen: (editor: MobileFieldEditor) => void;
  saving?: boolean;
  /**
   * Optional leading adornment (e.g. the user icon for the compact
   * Assigned To row). Rendered before the label; purely visual.
   */
  leadingIcon?: React.ReactNode;
  /**
   * Optional empty-state text override (e.g. "Unassigned" for the
   * assignee row instead of the generic "Select" placeholder).
   * Rendered in the value style (not the muted placeholder style).
   */
  emptyText?: string;
}) {
  const kind = getMobileFieldKind(editor);
  const label = editor.labelOverride ?? editor.field.name;
  const display = formatMobileFieldValue(editor, members);
  const placeholder = emptyText ?? placeholderFor(editor, kind);
  const placeholderMuted = emptyText == null;
  const isEmpty = display === null || display === '';
  const readonly = kind === 'readonly';

  const chip = (() => {
    if (isEmpty || kind === 'assignee' || kind === 'leadQuality') return null;
    if (editor.field.field_type !== 'single_select' || !display) return null;
    return getSelectChip(editor.field.name, display);
  })();

  const content = (
    <>
      {leadingIcon ? (
        <span className={styles.icon} aria-hidden>
          {leadingIcon}
        </span>
      ) : null}
      <span className={styles.label}>{label}</span>
      <span className={styles.valueWrap}>
        <span
          className={cn(
            styles.value,
            editor.field.field_type === 'text' && styles.valueMultiline,
            isEmpty && placeholderMuted && styles.placeholder,
          )}
        >
          {isEmpty ? (
            placeholder
          ) : kind === 'leadQuality' || kind === 'assignee' ? (
            <LeadQualityOrAssigneeValue editor={editor} members={members} />
          ) : chip ? (
            <SelectChipView chip={chip}>{display!}</SelectChipView>
          ) : (
            display
          )}
        </span>
        {saving ? (
          <Loader2
            className="size-4 shrink-0 animate-spin text-muted-foreground"
            aria-label="Saving"
          />
        ) : null}
      </span>
    </>
  );

  if (readonly) {
    return (
      <div
        className={cn(styles.row, styles.rowReadonly)}
        aria-label={`${label}: ${display ?? 'empty'}`}
      >
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={styles.row}
      data-mws-field={editor.field.id}
      onClick={() => onOpen(editor)}
      aria-label={`Edit ${label}${isEmpty ? ' (empty)' : `: ${display}`}`}
    >
      {content}
    </button>
  );
}

function LeadQualityOrAssigneeValue({
  editor,
  members,
}: {
  editor: MobileFieldEditor;
  members: readonly { user_id: string; full_name: string | null }[];
}) {
  const display = formatMobileFieldValue(editor, members);
  if (!display) return null;
  if (isAssigneeField(editor.field)) {
    const base =
      displayWorkspaceValue(editor.field, editor.stored ?? null) ??
      defaultBusinessValue(editor.field);
    const chip =
      base === ASSIGNED_TO_UNASSIGNED
        ? UNASSIGNED_CHIP
        : base
          ? assigneeChipFor(base.trim(), members.map((m) => m.user_id))
          : null;
    return chip ? (
      <SelectChipView chip={chip}>{display}</SelectChipView>
    ) : (
      <>{display}</>
    );
  }
  const chip = getSelectChip(editor.field.name, display);
  return chip ? (
    <SelectChipView chip={chip}>{display}</SelectChipView>
  ) : (
    <>{display}</>
  );
}

// ---------------------------------------------------------------------------
// Bottom-sheet shell rendered INSIDE the detail overlay (absolute).
// Backdrop closes only this editor; Escape/Back handled here so the
// detail sheet underneath never closes by accident.
// ---------------------------------------------------------------------------

export function MobileBottomSheet({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const [closing, setClosing] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // Guard + timer live in refs (never in effect cleanup): the close
  // timer must survive the re-render caused by `closing` turning true.
  // (A previous revision cleared the pending timer inside the same
  // effect that subscribed Escape/focus, so X/backdrop/Escape armed a
  // fade-out that never called onClose — a zombie invisible overlay
  // kept swallowing every tap and editors could only open once.)
  const closingRef = useRef(false);
  const closeTimer = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    closeTimer.current = window.setTimeout(() => {
      onCloseRef.current();
    }, 170);
  }, []);

  // Focus the visible X on mount (never the search input, so the
  // mobile keyboard stays closed until the user taps Search).
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        requestClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [requestClose]);

  // Timer cleanup runs only on unmount — never on re-render — so a
  // close in flight is never cancelled by its own animation frame.
  useEffect(() => {
    return () => {
      if (closeTimer.current !== null)
        window.clearTimeout(closeTimer.current);
    };
  }, []);

  return (
    <div
      className={cn(styles.editorOverlay, closing && styles.editorOverlayClosing)}
      data-mws-editor-open="true"
      onClick={requestClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className={cn(styles.editorSheet, closing && styles.editorSheetClosing)}
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className={styles.editorHandleZone} aria-hidden>
          <span className={styles.editorHandle} />
        </div>
        <div className={styles.editorHeader}>
          <span className={styles.editorTitle}>{title}</span>
          <button
            ref={closeRef}
            type="button"
            className={styles.editorClose}
            onClick={requestClose}
            aria-label={`Close ${title} editor`}
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>
        {children}
        {footer ? <div className={styles.editorFooter}>{footer}</div> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Option-selection sheet (single-select + assignee + Lead Quality + multi).
// No autofocus on search — keyboard opens only on explicit tap.
// ---------------------------------------------------------------------------

export interface MobileOptionItem {
  value: string;
  label: string;
  disabled?: boolean;
  hint?: string;
  chipBackground?: string;
  chipColor?: string;
  suffix?: React.ReactNode;
}

export function MobileOptionSheet({
  title,
  options,
  selected,
  multiSelected,
  showClear,
  readOnlyNote,
  onClear,
  onPick,
  onToggleMulti,
  onClose,
  savingValue,
}: {
  title: string;
  options: MobileOptionItem[];
  selected?: string | null;
  multiSelected?: string[];
  showClear: boolean;
  readOnlyNote?: string | null;
  onClear: () => void;
  onPick: (value: string) => void;
  onToggleMulti?: (value: string) => void;
  onClose: () => void;
  savingValue?: string | null;
}) {
  const [query, setQuery] = useState('');
  const showSearch = options.length > OPTION_SEARCH_THRESHOLD;
  const visible = showSearch
    ? filterCellOptions(
        options.map((o) => ({ value: o.value, label: o.label })),
        query,
      ).flatMap((f) => options.filter((o) => o.value === f.value))
    : options;

  return (
    <MobileBottomSheet title={title} onClose={onClose}>
      {readOnlyNote ? (
        <p className={styles.editorNote} role="note">
          {readOnlyNote}
        </p>
      ) : null}
      {showSearch ? (
        <div className={styles.editorSearchWrap}>
          <input
            type="search"
            className={styles.editorSearch}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search options"
            aria-label={`Search ${title} options`}
            autoFocus={false}
            autoComplete="off"
            enterKeyHint="search"
          />
        </div>
      ) : null}
      <div className={styles.editorList} role="listbox" aria-label={title}>
        {showClear ? (
          <button
            type="button"
            role="option"
            aria-selected={selected === null || selected === undefined}
            className={cn(styles.optionRow, styles.optionClear)}
            onClick={onClear}
            disabled={savingValue === '__clear__'}
          >
            <span className={styles.optionLabel}>Clear</span>
            {savingValue === '__clear__' ? (
              <Loader2 className="size-4 animate-spin" aria-label="Clearing" />
            ) : null}
          </button>
        ) : null}
        {visible.map((o) => {
          const isSelected = multiSelected
            ? multiSelected.includes(o.value)
            : selected === o.value;
          const chip =
            o.chipBackground && o.chipColor
              ? { background: o.chipBackground, color: o.chipColor }
              : null;
          return (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={isSelected}
              disabled={o.disabled || savingValue === o.value}
              title={o.hint}
              className={cn(
                styles.optionRow,
                o.disabled && styles.optionRowDisabled,
              )}
              onClick={() =>
                multiSelected && onToggleMulti
                  ? onToggleMulti(o.value)
                  : onPick(o.value)
              }
            >
              <span className={styles.optionLabel}>
                {chip ? (
                  <SelectChipView chip={chip}>{o.label}</SelectChipView>
                ) : (
                  o.label
                )}
                {o.suffix ? (
                  <span className={styles.deliverySuffix}> {o.suffix}</span>
                ) : null}
              </span>
              {savingValue === o.value ? (
                <Loader2 className="size-4 animate-spin" aria-label="Saving" />
              ) : isSelected ? (
                <span className={styles.optionCheck} aria-label="Selected">
                  <Check className="size-5" aria-hidden />
                </span>
              ) : null}
            </button>
          );
        })}
        {visible.length === 0 ? (
          <p className={styles.editorNote} role="status">
            No options match.
          </p>
        ) : null}
      </div>
    </MobileBottomSheet>
  );
}

// ---------------------------------------------------------------------------
// Lead Quality delivery states (same ledger endpoint + polling as desktop).
// ---------------------------------------------------------------------------

function useLeadQualityStates(
  flowId: string,
  runId: string,
  active: boolean,
) {
  const [states, setStates] = useState<Record<string, string>>({});
  const fetchStates = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/integrations/meta-crm/lead-events?flow_id=${encodeURIComponent(flowId)}&run_id=${encodeURIComponent(runId)}`,
        { cache: 'no-store' },
      );
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        events?: Array<{ eventName: string; status: string }>;
      } | null;
      if (!res.ok || !body?.ok) return;
      const map: Record<string, string> = {};
      for (const e of body.events ?? []) {
        if (typeof e.eventName === 'string' && e.eventName !== '')
          map[e.eventName] = e.status;
      }
      setStates(map);
    } catch {
      // Badges stay empty; save path still enforces + reports.
    }
  }, [flowId, runId]);

  useEffect(() => {
    if (!active) return;
    // Event-driven ledger fetch (mirrors desktop LeadQualitySelect):
    // badges load on open, refresh after sends, poll while queued.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchStates();
  }, [active, fetchStates]);

  const hasPending = Object.values(states).some((s) => s === 'pending');
  useEffect(() => {
    if (!active || !hasPending) return;
    const t = window.setInterval(() => {
      void fetchStates();
    }, 5000);
    return () => window.clearInterval(t);
  }, [active, hasPending, fetchStates]);

  return { states, refresh: fetchStates };
}

export function MobileLeadQualitySheet({
  editor,
  onClose,
}: {
  editor: MobileFieldEditor;
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field);
  const { states, refresh } = useLeadQualityStates(
    editor.flowId,
    editor.runId,
    true,
  );
  const [savingValue, setSavingValue] = useState<string | null>(null);
  const sendingRef = useRef(false);

  async function handleActivate(value: string): Promise<void> {
    if (sendingRef.current || savingValue) return;
    if (value === '__clear__') {
      setSavingValue(value);
      try {
        const ok = await saveMobileFieldValue(editor, null);
        if (ok) {
          await refresh();
          onClose();
        }
      } finally {
        setSavingValue(null);
      }
      return;
    }
    if (value === INITIAL_LEAD_DISPLAY) {
      await handleInitialLeadSend();
      return;
    }
    const eventName = leadQualityToEvent(value);
    if (!eventName) {
      setSavingValue(value);
      try {
        const ok = await saveMobileFieldValue(editor, value);
        if (ok) {
          await refresh();
          onClose();
        }
      } finally {
        setSavingValue(null);
      }
      return;
    }
    const current = states[eventName];
    if (current === 'sent') {
      toast.info('Already sent to the current dataset.');
      return;
    }
    if (current === 'pending') {
      toast.info('Already queued for the current dataset.');
      return;
    }
    sendingRef.current = true;
    setSavingValue(value);
    try {
      const previous = shown;
      if (value !== previous) {
        const ok = await saveMobileFieldValue(editor, value);
        if (!ok) return;
      }
      const res = await fetch(
        '/api/integrations/meta-crm/workspace-direct-send',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            flow_id: editor.flowId,
            run_id: editor.runId,
            value,
            ...(value !== previous && typeof previous === 'string'
              ? { from_display: previous }
              : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        already?: boolean;
        queued?: boolean;
        deduplicated?: boolean;
        deliveryStatus?: string;
        delivery?: {
          state?: string;
          deliveryStatus?: string;
          deduplicated?: boolean;
          message?: string;
        };
        error?: string;
      } | null;
      if (!res.ok || !json?.ok) {
        throw new Error(
          typeof json?.error === 'string' && json.error !== ''
            ? json.error
            : `Submission failed (${res.status}).`,
        );
      }
      const delivery = json.delivery;
      if (json.already || delivery?.state === 'duplicate') {
        const status = json.deliveryStatus ?? delivery?.deliveryStatus ?? '';
        if (status === 'sent')
          toast.info('Already sent to the current dataset.');
        else if (status === 'pending')
          toast.info('Already queued for the current dataset.');
        else toast.info(`Already recorded (${status || 'recorded'}).`);
      } else if (json.deduplicated || delivery?.deduplicated) {
        toast.success('Already queued for the current dataset.');
      } else if (json.queued || delivery?.state === 'queued') {
        toast.success('Event queued for delivery to Meta.');
      } else if (delivery?.state === 'blocked' || delivery?.state === 'none') {
        toast.info(
          typeof delivery.message === 'string' && delivery.message !== ''
            ? delivery.message
            : 'Status saved. This event cannot be sent right now.',
        );
      }
      await refresh();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Submission failed.');
    } finally {
      sendingRef.current = false;
      setSavingValue(null);
    }
  }

  async function handleInitialLeadSend(): Promise<void> {
    const recorded = states['Lead'];
    if (recorded === 'sent') {
      toast.info('Initial Lead has already been sent to Meta for this lead.');
      return;
    }
    if (recorded === 'pending') {
      toast.info('Initial Lead is already queued for delivery to Meta.');
      return;
    }
    sendingRef.current = true;
    setSavingValue(INITIAL_LEAD_DISPLAY);
    try {
      const res = await fetch(
        '/api/integrations/meta-crm/workspace-direct-send',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            flow_id: editor.flowId,
            run_id: editor.runId,
            value: INITIAL_LEAD_DISPLAY,
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        already?: boolean;
        queued?: boolean;
        deduplicated?: boolean;
        deliveryStatus?: string;
        delivery?: { state?: string; deliveryStatus?: string; message?: string };
        error?: string;
      } | null;
      if (!res.ok || !json?.ok) {
        throw new Error(
          typeof json?.error === 'string' && json.error !== ''
            ? json.error
            : `Submission failed (${res.status}).`,
        );
      }
      if (json.already) toast.info('Initial Lead was already recorded.');
      else if (json.deduplicated || json.queued)
        toast.success('Initial Lead is queued for delivery to Meta.');
      else toast.success('Initial Lead queued for delivery to Meta.');
      await refresh();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Submission failed.');
    } finally {
      sendingRef.current = false;
      setSavingValue(null);
    }
  }

  const suffixFor = (eventName: string | null) => {
    if (!eventName || !(eventName in states)) {
      if (!eventName) return null;
      const label = leadQualityDeliveryLabel(undefined);
      return <span>· {label}</span>;
    }
    const label = leadQualityDeliveryLabel(states[eventName]);
    return <span>· {label}</span>;
  };

  const options: MobileOptionItem[] = useMemo(() => {
    const items: MobileOptionItem[] = [
      {
        value: INITIAL_LEAD_DISPLAY,
        label: INITIAL_LEAD_DISPLAY,
        suffix: suffixFor('Lead'),
        disabled: states['Lead'] === 'sent',
        hint:
          states['Lead'] === 'sent'
            ? 'Initial Lead has already been sent to Meta for this lead.'
            : 'Send the initial Lead event to Meta without changing the status',
      },
    ];
    for (const o of LEAD_QUALITY_DROPDOWN_OPTIONS) {
      const chip = getSelectChip(editor.field.name, o);
      const eventName = leadQualityToEvent(o);
      items.push({
        value: o,
        label: o,
        chipBackground: chip?.background,
        chipColor: chip?.color,
        suffix: suffixFor(eventName),
      });
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [states, editor.field.name]);

  return (
    <MobileOptionSheet
      title={title}
      options={options}
      selected={shown ?? null}
      showClear
      onClear={() => void handleActivate('__clear__')}
      onPick={(v) => void handleActivate(v)}
      onClose={onClose}
      savingValue={savingValue}
    />
  );
}

// ---------------------------------------------------------------------------
// Generic single-select + assignee + multi sheets (same save path).
// ---------------------------------------------------------------------------

export function MobileSingleSelectSheet({
  editor,
  onClose,
}: {
  editor: MobileFieldEditor;
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field);
  const [savingValue, setSavingValue] = useState<string | null>(null);
  const fieldOptions = editor.field.options ?? [];
  const options: MobileOptionItem[] = fieldOptions.map((o) => {
    const chip = getSelectChip(editor.field.name, o);
    return {
      value: o,
      label: o,
      chipBackground: chip?.background,
      chipColor: chip?.color,
    };
  });

  async function pick(value: string) {
    if (savingValue) return;
    if (value === '__clear__') {
      setSavingValue(value);
      try {
        const ok = await saveMobileFieldValue(editor, null);
        if (ok) onClose();
      } finally {
        setSavingValue(null);
      }
      return;
    }
    setSavingValue(value);
    try {
      const ok = await saveMobileFieldValue(editor, value);
      if (ok) onClose();
    } finally {
      setSavingValue(null);
    }
  }

  return (
    <MobileOptionSheet
      title={title}
      options={options}
      selected={shown ?? null}
      showClear
      onClear={() => void pick('__clear__')}
      onPick={(v) => void pick(v)}
      onClose={onClose}
      savingValue={savingValue}
    />
  );
}

export function MobileAssigneeSheet({
  editor,
  members,
  onClose,
}: {
  editor: MobileFieldEditor;
  members: readonly { user_id: string; full_name: string | null }[];
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const base =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field);
  const [savingValue, setSavingValue] = useState<string | null>(null);
  const rosterIds = members.map((m) => m.user_id);
  const allOptions = buildAssigneeOptions(members, base);
  const options: MobileOptionItem[] = allOptions.map((o) => {
    if (o.kind === 'clear')
      return { value: o.value, label: 'Clear' };
    if (o.kind === 'unassigned') {
      return {
        value: o.value,
        label: o.label,
        chipBackground: UNASSIGNED_CHIP.background,
        chipColor: UNASSIGNED_CHIP.color,
      };
    }
    const chip =
      o.kind === 'member' ? assigneeChipFor(o.value, rosterIds) : null;
    return {
      value: o.value,
      label: o.label,
      chipBackground: chip?.background,
      chipColor: chip?.color,
    };
  });

  async function pick(value: string) {
    if (savingValue) return;
    setSavingValue(value);
    try {
      const ok = await saveMobileFieldValue(
        editor,
        value === ASSIGNED_TO_CLEAR_SENTINEL ? null : value,
      );
      if (ok) onClose();
    } finally {
      setSavingValue(null);
    }
  }

  return (
    <MobileOptionSheet
      title={title}
      options={options.filter((o) => o.label !== 'Clear')}
      selected={base ?? null}
      showClear
      onClear={() => void pick(ASSIGNED_TO_CLEAR_SENTINEL)}
      onPick={(v) => void pick(v)}
      onClose={onClose}
      savingValue={savingValue}
    />
  );
}

export function MobileMultiSelectSheet({
  editor,
  onClose,
}: {
  editor: MobileFieldEditor;
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field);
  const picked = useMemo(() => parseMultiSelectValue(shown), [shown]);
  const [savingValue, setSavingValue] = useState<string | null>(null);
  const options: MobileOptionItem[] = (editor.field.options ?? []).map((o) => ({
    value: o,
    label: o,
  }));

  async function toggle(value: string) {
    if (savingValue) return;
    const next = picked.includes(value)
      ? picked.filter((p) => p !== value)
      : [...picked, value];
    setSavingValue(value);
    try {
      await saveMobileFieldValue(editor, next);
    } finally {
      setSavingValue(null);
    }
  }

  return (
    <MobileOptionSheet
      title={title}
      options={options}
      multiSelected={picked}
      showClear={false}
      onClear={() => {}}
      onPick={() => {}}
      onToggleMulti={(v) => void toggle(v)}
      onClose={onClose}
      savingValue={savingValue}
    />
  );
}

// ---------------------------------------------------------------------------
// Text sheet: multiline textarea (text) or single input (others).
// No desktop "Ctrl/Cmd+Enter" hint. Save/Cancel sticky above keyboard.
// Unsaved changes require explicit Discard (never silent).
// ---------------------------------------------------------------------------

export function MobileTextSheet({
  editor,
  onClose,
}: {
  editor: MobileFieldEditor;
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field) ??
    '';
  const [draft, setDraft] = useState(shown);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirty = draft !== shown;
  const multiline = editor.field.field_type === 'text';
  const isUrl = editor.field.field_type === 'url';
  const inputType =
    editor.field.field_type === 'number' ||
    editor.field.field_type === 'currency'
      ? 'number'
      : isUrl
        ? 'url'
        : 'text';

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const ok = await saveMobileFieldValue(editor, draft);
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }

  function requestClose() {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  return (
    <MobileBottomSheet
      title={title}
      onClose={requestClose}
      footer={
        <>
          <button
            type="button"
            className={cn(styles.footerBtn, styles.footerSecondary)}
            onClick={requestClose}
            aria-label={dirty ? 'Cancel editing' : 'Cancel'}
          >
            Cancel
          </button>
          <button
            type="button"
            className={cn(styles.footerBtn, styles.footerPrimary)}
            onClick={() => void save()}
            disabled={saving}
            aria-label={`Save ${title}`}
          >
            {saving ? (
              <Loader2 className="size-5 animate-spin" aria-label="Saving" />
            ) : (
              'Save'
            )}
          </button>
        </>
      }
    >
      <div className={styles.editorBody}>
        <p className={styles.currentValue}>
          Current: <strong>{shown === '' ? '—' : shown}</strong>
        </p>
        {multiline ? (
          <textarea
            className={styles.textArea}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setConfirmDiscard(false);
            }}
            placeholder={placeholderFor(editor)}
            aria-label={`${title} text`}
            rows={5}
          />
        ) : (
          <input
            className={styles.singleInput}
            type={inputType}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setConfirmDiscard(false);
            }}
            placeholder={placeholderFor(editor)}
            aria-label={`${title} value`}
            inputMode={inputType === 'number' ? 'decimal' : undefined}
          />
        )}
        <div className={styles.charRow}>
          <span aria-live="polite">
            {draft.length} {draft.length === 1 ? 'character' : 'characters'}
          </span>
        </div>
        {isUrl && shown ? (
          <a
            href={shown}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.linkAction}
          >
            Open link
          </a>
        ) : null}
        {confirmDiscard ? (
          <p className={styles.dirtyNotice} role="alert">
            You have unsaved changes. Tap Cancel again to discard, or Save to
            keep them.
          </p>
        ) : dirty ? (
          <p className={styles.currentValue} role="status">
            You have unsaved changes — Save or Cancel to proceed.
          </p>
        ) : null}
      </div>
    </MobileBottomSheet>
  );
}

// ---------------------------------------------------------------------------
// Date / datetime sheet: native controls kept inside the viewport.
// Same wire format as desktop (yyyy-mm-dd / yyyy-mm-ddThh:mm).
// ---------------------------------------------------------------------------

function splitDateTime(stored: string | null): { date: string; time: string } {
  if (!stored) return { date: '', time: '' };
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(stored);
  const date = dateMatch ? dateMatch[1] : '';
  const timeMatch = /T(\d{2}:\d{2})/.exec(stored);
  if (timeMatch) return { date, time: timeMatch[1] };
  // Try parsing display/ISO fallbacks into local parts.
  const t = Date.parse(stored);
  if (Number.isNaN(t)) return { date, time: '' };
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date:
      date ||
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

export function MobileDateSheet({
  editor,
  onClose,
}: {
  editor: MobileFieldEditor;
  onClose: () => void;
}) {
  const title = editor.labelOverride ?? editor.field.name;
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field);
  const formatted = formatMobileFieldValue(editor, []) ?? '—';
  const isDateTime = editor.field.field_type === 'datetime';
  const initial = splitDateTime(shown);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [saving, setSaving] = useState(false);

  const nextValue = isDateTime
    ? date
      ? `${date}T${time || '00:00'}`
      : ''
    : date;

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const ok = await saveMobileFieldValue(
        editor,
        nextValue === '' ? null : nextValue,
      );
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }

  async function clear() {
    if (saving) return;
    setSaving(true);
    try {
      const ok = await saveMobileFieldValue(editor, null);
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <MobileBottomSheet
      title={title}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className={cn(styles.footerBtn, styles.footerSecondary)}
            onClick={onClose}
            aria-label="Cancel date editing"
          >
            Cancel
          </button>
          <button
            type="button"
            className={cn(styles.footerBtn, styles.footerPrimary)}
            onClick={() => void save()}
            disabled={saving}
            aria-label={`Save ${title}`}
          >
            {saving ? (
              <Loader2 className="size-5 animate-spin" aria-label="Saving" />
            ) : (
              'Save'
            )}
          </button>
        </>
      }
    >
      <div className={styles.editorBody}>
        <p className={styles.currentValue}>
          Current: <strong>{formatted}</strong>
        </p>
        <div className={isDateTime ? styles.dateGrid : undefined}>
          <label className={styles.dateField}>
            Date
            <input
              type="date"
              className={styles.singleInput}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              aria-label={`${title} date`}
            />
          </label>
          {isDateTime ? (
            <label className={styles.dateField}>
              Time
              <input
                type="time"
                className={styles.singleInput}
                value={time}
                onChange={(e) => setTime(e.target.value)}
                aria-label={`${title} time`}
              />
            </label>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.linkAction}
          onClick={() => void clear()}
          disabled={saving}
        >
          Clear date
        </button>
      </div>
    </MobileBottomSheet>
  );
}

// ---------------------------------------------------------------------------
// Read-only CRM lock note for Lead Quality on ineligible tables.
// ---------------------------------------------------------------------------

export function leadQualityLockedNote(): string {
  return CRM_TABLE_READONLY_DROPDOWN_NOTE;
}

export type { WorkspaceField };
