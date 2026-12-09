'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Layers,
  Loader2,
  Phone,
  X,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  ASSIGNED_TO_UNASSIGNED,
  type AssigneeMember,
} from '@/lib/flows/workspace-assignee';
import { isAssigneeField } from '@/lib/flows/workspace-assignee';
import {
  assigneeChipFor,
  UNASSIGNED_CHIP,
} from '@/lib/flows/workspace-select-chips';
import { DialAction } from '@/components/workspace/dial-action';
import { TravelCrmAction } from '@/components/workspace/travel-crm-action';
import { MetaCrmSendSection } from '@/components/workspace/meta-crm-send-section';
import { LeadRecordings } from '@/components/workspace/lead-recordings';
import { formatMobileDateTime } from '@/components/workspace/workspace-mobile-list';
import {
  displayWorkspaceValue,
  type WorkspaceField,
} from '@/lib/flows/workspace-fields';
import { defaultBusinessValue } from '@/lib/flows/workspace-defaults';
import {
  isLeadQualityField,
} from '@/lib/flows/workspace-defaults';
import {
  formatMobileFieldValue,
  getMobileFieldKind,
  MobileAssigneeSheet,
  MobileDateSheet,
  MobileFieldRow,
  MobileLeadQualitySheet,
  MobileMultiSelectSheet,
  MobileSingleSelectSheet,
  MobileTextSheet,
  saveMobileFieldValue,
} from '@/components/workspace/workspace-mobile-editors';
import {
  resolveSwipeNav,
} from '@/components/workspace/workspace-mobile-navigation';
import type {
  MobileFieldEditor,
  MobileLeadDetail,
} from '@/components/workspace/workspace-mobile-detail';
import styles from './workspace-mobile-sheet.module.css';

function checkboxShown(editor: MobileFieldEditor): string {
  const shown =
    displayWorkspaceValue(editor.field, editor.stored ?? null) ??
    defaultBusinessValue(editor.field as WorkspaceField) ??
    '';
  return shown;
}

function SheetSection({
  icon,
  title,
  action,
  children,
  defaultOpen = true,
}: {
  icon: React.ReactNode;
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-border border-b py-3 last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 text-left"
      >
        <span className="text-muted-foreground" aria-hidden>
          {icon}
        </span>
        <span className="text-foreground flex-1 text-sm font-semibold">
          {title}
        </span>
        {action}
        {open ? (
          <ChevronUp className="text-muted-foreground size-4" aria-hidden />
        ) : (
          <ChevronDown className="text-muted-foreground size-4" aria-hidden />
        )}
      </button>
      {open ? <div className="mt-2">{children}</div> : null}
    </section>
  );
}

export function WorkspaceMobileSheet({
  detail,
  open,
  onClose,
  members,
  crmAllowedFlowIds,
  onPrevNavigate,
  onNextNavigate,
  navBusy,
}: {
  detail: MobileLeadDetail | null;
  open: boolean;
  onClose: () => void;
  members: readonly AssigneeMember[];
  crmAllowedFlowIds: string[] | null;
  /** Go to the previous lead. Null when already on the first lead. */
  onPrevNavigate: (() => void) | null;
  /** Go to the next lead. Null when already on the last lead. */
  onNextNavigate: (() => void) | null;
  /** True while a cross-page turn is fetching the next page. */
  navBusy: boolean;
}) {
  const [render, setRender] = useState(open && !!detail);
  const [closing, setClosing] = useState(false);
  const [prev, setPrev] = useState({ open, detail });
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<number>(0);
  const pushedEditorRef = useRef<string | null>(null);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const [checkboxSaving, setCheckboxSaving] = useState<string | null>(null);
  // Swipe-to-navigate bookkeeping: the start point of the tracked
  // single touch, plus a short click-suppression window after a
  // recognized swipe so the row under the finger doesn't open.
  const touchRef = useRef<{
    x: number;
    y: number;
    t: number;
    id: number;
  } | null>(null);
  const suppressTapRef = useRef(0);
  // Entering-lead slide (direction follows the serial change).
  const [navAnim, setNavAnim] = useState<{
    seq: number;
    dir: 'prev' | 'next';
  } | null>(null);
  const navSeqRef = useRef(0);
  const prevNavRunRef = useRef<string | null>(null);
  const prevNavSerialRef = useRef<number | null>(null);
  // Call Recordings visibility: hidden only on positively confirmed
  // zero recordings (successful fetch returning []). Loading and
  // failed requests keep the section visible — never hide on a
  // guess. Keyed per contact so switching leads never leaks another
  // lead's empty state; reopening refetches and reveals new
  // recordings automatically.
  const [recordingsEmptyByContact, setRecordingsEmptyByContact] = useState<
    Record<string, boolean>
  >({});

  // Open/close transitions use the render-phase adjustment pattern
  // (compare + set during render, never synchronously in an effect):
  // opening mounts instantly, closing plays the slide-down first.
  if (prev.open !== open || prev.detail !== detail) {
    setPrev({ open, detail });
    if (open && detail) {
      setRender(true);
      setClosing(false);
    } else if (render) {
      setClosing(true);
    }
  }

  // End the close animation by unmounting after it finishes.
  useEffect(() => {
    if (!closing) return;
    const t = window.setTimeout(() => {
      setRender(false);
      setClosing(false);
    }, 220);
    return () => window.clearTimeout(t);
  }, [closing]);

  // Lock background scroll while open; the list behind stays mounted
  // so its scroll position is preserved automatically.
  useEffect(() => {
    if (!render) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [render]);

  useEffect(() => {
    if (!render) return;
    const onKey = (e: KeyboardEvent) => {
      // A nested field editor handles its own Escape (capture phase)
      // and closes only itself. The detail sheet must not close too.
      if (e.key === 'Escape') {
        if (
          document.querySelector('[data-mws-editor-open="true"]') ||
          activeFieldId !== null
        )
          return;
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [render, onClose, activeFieldId]);

  // Reset the active editor whenever a different lead opens, and
  // restart the detail scroll at the top. Local UI state reset on
  // external lead change (no derived data).
  useEffect(() => {
    setActiveFieldId(null);
    pushedEditorRef.current = null;
    const r = detail?.runId ?? null;
    const s = detail?.serialNumber ?? null;
    if (
      prevNavRunRef.current !== null &&
      r !== null &&
      r !== prevNavRunRef.current
    ) {
      setNavAnim({
        seq: navSeqRef.current++,
        dir:
          s !== null &&
          prevNavSerialRef.current !== null &&
          s < prevNavSerialRef.current
            ? 'prev'
            : 'next',
      });
    }
    prevNavRunRef.current = r;
    prevNavSerialRef.current = s;
    try {
      scrollRef.current?.scrollTo?.({ top: 0 });
    } catch {
      // ignore (SSR/tests)
    }
    // Serial is read for the slide direction but intentionally not a
    // dep: a serial-only change (same lead, list reordered behind the
    // modal) must not reset editor state or scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.runId]);

  const restoreEditorFocus = useCallback((fieldId: string) => {
    try {
      const el = document.querySelector<HTMLElement>(
        `[data-mws-field="${CSS.escape(fieldId)}"]`,
      );
      el?.focus();
    } catch {
      // ignore (SSR/tests)
    }
  }, []);

  // Android Back closes only the top editor: push a history entry on
  // open; Back pops it (popstate) and we close the editor instead of
  // leaving the page. UI closes pop the entry explicitly.
  useEffect(() => {
    if (activeFieldId === null) return;
    if (pushedEditorRef.current === activeFieldId) return;
    pushedEditorRef.current = activeFieldId;
    try {
      window.history.pushState({ mwsFieldEditor: activeFieldId }, '');
    } catch {
      // History unavailable (tests/SSR) — Escape/X still close.
    }
    const onPop = () => {
      pushedEditorRef.current = null;
      setActiveFieldId(null);
      restoreEditorFocus(activeFieldId);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [activeFieldId, restoreEditorFocus]);

  const closeActiveEditor = useCallback(
    (fieldId: string | null) => {
      if (pushedEditorRef.current !== null) {
        pushedEditorRef.current = null;
        try {
          // Pop the entry pushed on open so Back history stays clean.
          // Guarded: no-op when history is unavailable.
          if (window.history.length > 0) window.history.back();
        } catch {
          // ignore
        }
      }
      setActiveFieldId(null);
      if (fieldId) restoreEditorFocus(fieldId);
      // Restore the detail scroll position saved on open.
      const el = scrollRef.current;
      if (el) {
        try {
          el.scrollTop = savedScrollRef.current;
        } catch {
          // ignore
        }
      }
    },
    [restoreEditorFocus],
  );

  const openEditorFor = useCallback((editor: MobileFieldEditor) => {
    // A swipe that just ended over a row must never open its editor.
    if (Date.now() - suppressTapRef.current < 350) return;
    const kind = getMobileFieldKind(editor);
    // Follow-up scheduling keeps its existing dialog entry point.
    if (kind === 'intercept' && editor.onEditIntercept) {
      editor.onEditIntercept();
      return;
    }
    // Checkbox commits immediately (same save path, no sheet).
    if (kind === 'checkbox') {
      const current = checkboxShown(editor) === 'true' ? 'true' : 'false';
      const next = current === 'true' ? false : true;
      setCheckboxSaving(editor.field.id);
      void saveMobileFieldValue(editor, next).finally(() =>
        setCheckboxSaving(null),
      );
      return;
    }
    try {
      const el = scrollRef.current;
      if (el) savedScrollRef.current = el.scrollTop;
    } catch {
      // ignore
    }
    setActiveFieldId(editor.field.id);
  }, []);

  // Navigation is locked while an editor is open or a save is in
  // flight (the editor overlay already covers the sheet, so this
  // mainly guards keyboard focus order). Swipes are additionally
  // gated per-gesture below (edges, selection, inputs).
  const navLocked = activeFieldId !== null || checkboxSaving !== null;

  const onContentTouchStart = useCallback((e: React.TouchEvent) => {
    if (e.touches.length !== 1) {
      touchRef.current = null;
      return;
    }
    const t = e.touches[0];
    const target = e.target as HTMLElement | null;
    if (
      target?.closest?.(
        'input, textarea, select, [contenteditable="true"]'
      )
    ) {
      // Caret positioning, dropdowns, and editable text own these
      // touches; never treat a touch starting on them as a swipe.
      // Field rows and links stay swipeable: a real swipe moves far
      // enough that the browser cancels the tap, and the 350ms
      // suppress window below catches any stragglers.
      touchRef.current = null;
      return;
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.getSelection === 'function' &&
      String(window.getSelection()?.toString() ?? '') !== ''
    ) {
      touchRef.current = null;
      return;
    }
    // Keep clear of the OS edge-back gesture zones.
    const edge = 24;
    const w = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (t.clientX < edge || (w > 0 && t.clientX > w - edge)) {
      touchRef.current = null;
      return;
    }
    touchRef.current = {
      x: t.clientX,
      y: t.clientY,
      t: Date.now(),
      id: t.identifier,
    };
  }, []);

  const onContentTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      const s = touchRef.current;
      touchRef.current = null;
      if (!s) return;
      if (e.touches.length > 0) return;
      if (navLocked || navBusy) return;
      const all = Array.from(e.changedTouches);
      const t = all.find((x) => x.identifier === s.id) ?? all[0];
      if (!t) return;
      const dir = resolveSwipeNav({
        dx: t.clientX - s.x,
        dy: t.clientY - s.y,
        durationMs: Date.now() - s.t,
        touchCount: 1,
        edgeStart: false,
        hasSelection: false,
        onEditable: false,
      });
      if (!dir) return;
      const go = dir === 'next' ? onNextNavigate : onPrevNavigate;
      if (!go) return;
      // Swallow the tap that the browser may synthesize after the swipe.
      suppressTapRef.current = Date.now();
      go();
    },
    [navLocked, navBusy, onNextNavigate, onPrevNavigate]
  );

  if (!render || !detail) return null;

  const recordingsKnownEmpty =
    recordingsEmptyByContact[detail.contactId ?? ''] ?? false;

  const activeEditor =
    activeFieldId !== null
      ? (detail.editors.find((e) => e.field.id === activeFieldId) ?? null)
      : null;

  return (
    <div
      className={cn(styles.overlay, closing && styles.overlayClosing)}
      role="dialog"
      aria-modal="true"
      aria-label={`Lead details for ${detail.name ?? detail.phone ?? 'lead'}`}
      onClick={onClose}
    >
      <div
        role="document"
        onClick={(e) => e.stopPropagation()}
        className={cn(styles.sheet, closing && styles.sheetClosing)}
      >
        <div className={styles.header}>
          <span className="min-w-0 flex-1">
            <span className="text-foreground block truncate text-lg leading-tight font-bold">
              {detail.serialNumber != null
                ? `${detail.serialNumber}. ${detail.name ?? 'Unknown'}`
                : (detail.name ?? 'Unknown')}
            </span>
            <span className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-sm">
              <Phone className="size-4 shrink-0" aria-hidden />
              <span className="tabular-nums">{detail.phone ?? '—'}</span>
            </span>
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close lead details"
            className="bg-muted text-muted-foreground hover:text-foreground flex size-9 shrink-0 items-center justify-center rounded-full"
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>

        <div
          ref={scrollRef}
          className={styles.scroll}
          onTouchStart={onContentTouchStart}
          onTouchEnd={onContentTouchEnd}
          onTouchCancel={() => {
            touchRef.current = null;
          }}
        >
          <div
            key={detail.runId}
            className={
              navAnim
                ? navAnim.dir === 'next'
                  ? styles.slideFromRight
                  : styles.slideFromLeft
                : undefined
            }
            onAnimationEnd={() => setNavAnim(null)}
          >
          <dl className="grid grid-cols-3 gap-2">
            <div className="border-border border-r pr-2">
              <dt className="text-muted-foreground text-xs">Submission Time</dt>
              <dd className="text-foreground text-sm font-semibold tabular-nums">
                {formatMobileDateTime(detail.startedAt)}
              </dd>
            </div>
            <MobileAssigneeGridCell
              editors={detail.editors}
              members={members}
              assignedDisplay={detail.assignedDisplay}
              onOpen={openEditorFor}
            />
            <div>
              <dt className="text-muted-foreground text-xs">Stage</dt>
              <dd>
                {detail.stageDisplay ? (
                  detail.stageChip ? (
                    <span
                      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
                      style={{
                        backgroundColor: detail.stageChip.background,
                        color: detail.stageChip.color,
                      }}
                    >
                      {detail.stageDisplay}
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-blue-600/15 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300">
                      {detail.stageDisplay}
                    </span>
                  )
                ) : (
                  <span className="text-muted-foreground text-sm">—</span>
                )}
              </dd>
            </div>
          </dl>

          <SheetSection
            icon={<Layers className="size-4" aria-hidden />}
            title={`${detail.formAnswersTitle}`}
          >
            {detail.formAnswers.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                No answers collected yet.
              </p>
            ) : (
              <dl className="bg-muted/60 space-y-3 rounded-xl p-3 text-sm">
                {detail.formAnswers.map((a, i) => (
                  <div key={`${a.question}-${i}`}>
                    <dt className="text-muted-foreground">{a.question}</dt>
                    <dd className="text-foreground font-semibold break-words">
                      {a.answer}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </SheetSection>

          <SheetSection
            icon={<CalendarDays className="size-4" aria-hidden />}
            title="Details & Follow-up"
          >
            <div className="divide-border divide-y">
              {detail.editors
                .filter((ed) => !isAssigneeField(ed.field))
                .map((ed) => {
                  const locked = isLeadQualityLocked(
                    ed,
                    crmAllowedFlowIds,
                  );
                  const effective: MobileFieldEditor = locked
                    ? { ...ed, canEdit: false }
                    : ed;
                  return (
                    <MobileFieldRow
                      key={ed.field.id}
                      editor={effective}
                      members={effective.members ?? members}
                      saving={checkboxSaving === ed.field.id}
                      onOpen={openEditorFor}
                    />
                  );
                })}
            </div>
          </SheetSection>

          {detail.contactId && !recordingsKnownEmpty ? (
            <div className="border-border border-b py-3">
              <LeadRecordings
                key={detail.contactId}
                contactId={detail.contactId}
                onHasRecordingsChange={(has) => {
                  if (!has && detail.contactId) {
                    const cid = detail.contactId;
                    setRecordingsEmptyByContact((m) =>
                      m[cid] ? m : { ...m, [cid]: true }
                    );
                  }
                }}
              />
            </div>
          ) : null}

          {detail.showTravelCrm && detail.flowIdForActions ? (
            <div className="border-border border-b py-3">
              <TravelCrmAction
                key={detail.runId}
                flowId={detail.flowIdForActions}
                runId={detail.runId}
                onWorkspaceSynced={detail.onWorkspaceSynced}
                hideDescription
              />
            </div>
          ) : null}

          {detail.showMetaCrm && detail.flowIdForActions ? (
            <div className="border-border border-b py-3">
              <MetaCrmSendSection
                key={`${detail.runId}:${detail.crmPreviewBump}`}
                flowId={detail.flowIdForActions}
                runId={detail.runId}
                refreshToken={detail.crmPreviewBump}
              />
            </div>
          ) : null}

          {detail.metaDetailRows.length > 0 ? (
            <div className="py-3">
              <h3 className="text-foreground text-sm font-semibold">
                Additional Details
              </h3>
              <dl className="mt-2 space-y-2 text-sm">
                {detail.metaDetailRows.map((r) => (
                  <div key={r.label} className="flex justify-between gap-4">
                    <dt className="text-muted-foreground shrink-0">
                      {r.label}
                    </dt>
                    <dd
                      className={
                        r.mono
                          ? 'text-foreground max-w-[60%] text-right font-mono text-xs break-all'
                          : 'text-foreground max-w-[60%] text-right break-words'
                      }
                    >
                      {r.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
          </div>
        </div>

        <div className={styles.footer}>
          <div className={styles.dialWrap}>
            <DialAction
              phone={detail.phone}
              contactId={detail.contactId}
              flowId={detail.flowIdForActions}
              runId={detail.runId}
            />
          </div>
          <MobileWhatsappLauncher
            phone={detail.phone}
            className={styles.whatsapp}
            disabledClassName={styles.whatsappDisabled}
          />
        </div>
        {activeEditor ? (
          <ActiveFieldEditor
            editor={activeEditor}
            members={members}
            onClose={() => closeActiveEditor(activeEditor.field.id)}
          />
        ) : null}
        <button
          type="button"
          aria-label="Previous lead"
          disabled={!onPrevNavigate || navLocked || navBusy}
          onClick={(e) => {
            e.stopPropagation();
            onPrevNavigate?.();
          }}
          className={cn(styles.navArrow, styles.navArrowLeft)}
        >
          {navBusy ? (
            <Loader2 className="size-5 animate-spin" aria-hidden />
          ) : (
            <ChevronLeft className="size-5" aria-hidden />
          )}
        </button>
        <button
          type="button"
          aria-label="Next lead"
          disabled={!onNextNavigate || navLocked || navBusy}
          onClick={(e) => {
            e.stopPropagation();
            onNextNavigate?.();
          }}
          className={cn(styles.navArrow, styles.navArrowRight)}
        >
          {navBusy ? (
            <Loader2 className="size-5 animate-spin" aria-hidden />
          ) : (
            <ChevronRight className="size-5" aria-hidden />
          )}
        </button>
      </div>
    </div>
  );
}

import {
  MobileWhatsappLauncher,
} from '@/components/workspace/workspace-mobile-whatsapp';

function isLeadQualityLocked(
  editor: MobileFieldEditor,
  fallbackAllowed: string[] | null,
): boolean {
  if (!isLeadQualityField(editor.field)) return false;
  const allowed = editor.crmAllowedFlowIds ?? fallbackAllowed;
  return allowed != null && !allowed.includes(editor.flowId);
}

/** Assigned To cell inside the top info grid (Submission Time |
 * Assigned To | Stage). The whole value area is one tappable target
 * opening the existing mobile user-selection sheet; long names wrap
 * instead of truncating. Read-only when the user lacks permission. */
export function MobileAssigneeGridCell({
  editors,
  members,
  assignedDisplay,
  onOpen,
}: {
  editors: MobileFieldEditor[];
  members: readonly AssigneeMember[];
  assignedDisplay: string | null;
  onOpen: (editor: MobileFieldEditor) => void;
}) {
  const assignee = editors.find(
    (e) => e.field.name.trim().toLowerCase() === 'assigned to',
  );
  const label = 'Assigned To';
  if (!assignee || getMobileFieldKind(assignee) === 'readonly') {
    const display =
      (assignee
        ? formatMobileFieldValue(assignee, assignee.members ?? members)
        : null) ??
      assignedDisplay ??
      'Unassigned';
    return (
      <div className="border-border border-r pr-2">
        <dt className="text-muted-foreground text-xs">{label}</dt>
        <dd className="text-foreground max-w-full text-sm font-semibold break-words">
          {display}
        </dd>
      </div>
    );
  }
  const display =
    formatMobileFieldValue(assignee, assignee.members ?? members) ??
    'Unassigned';
  const base = (assignee.stored ?? '').trim();
  const rosterIds = (assignee.members ?? members).map((m) => m.user_id);
  const chip =
    base === ASSIGNED_TO_UNASSIGNED
      ? UNASSIGNED_CHIP
      : base
        ? assigneeChipFor(base, rosterIds)
        : null;
  return (
    <div className="border-border border-r pr-2">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="min-w-0">
        <button
          type="button"
          data-mws-field={assignee.field.id}
          aria-label={`Edit ${label}: ${display}`}
          onClick={() => onOpen(assignee)}
          className="flex min-h-[44px] w-full items-center justify-start"
        >
          {chip ? (
            <span
              className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
              style={{
                backgroundColor: chip.background,
                color: chip.color,
              }}
            >
              <span className="break-words">{display}</span>
            </span>
          ) : (
            <span className="text-foreground max-w-full text-sm font-semibold break-words">
              {display}
            </span>
          )}
        </button>
      </dd>
    </div>
  );
}

/** Single nested editor sheet for the active field (only one open at a time). */
function ActiveFieldEditor({
  editor,
  members,
  onClose,
}: {
  editor: MobileFieldEditor;
  members: readonly AssigneeMember[];
  onClose: () => void;
}) {
  const kind = getMobileFieldKind(editor);
  if (kind === 'assignee') {
    return (
      <MobileAssigneeSheet
        editor={editor}
        members={editor.members ?? members}
        onClose={onClose}
      />
    );
  }
  if (kind === 'leadQuality') {
    return <MobileLeadQualitySheet editor={editor} onClose={onClose} />;
  }
  if (kind === 'single') {
    return <MobileSingleSelectSheet editor={editor} onClose={onClose} />;
  }
  if (kind === 'multi') {
    return <MobileMultiSelectSheet editor={editor} onClose={onClose} />;
  }
  if (kind === 'date' || kind === 'datetime') {
    return <MobileDateSheet editor={editor} onClose={onClose} />;
  }
  // text / number / url / intercept-fallback all share the text sheet.
  // intercept kinds never reach here (opened directly), readonly never opens.
  return <MobileTextSheet editor={editor} onClose={onClose} />;
}
