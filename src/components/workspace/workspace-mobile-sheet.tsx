'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Layers,
  Phone,
  User,
  X,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { isDialablePhoneNumber } from '@/lib/dial/validation';
import type { AssigneeMember } from '@/lib/flows/workspace-assignee';
import { isAssigneeField } from '@/lib/flows/workspace-assignee';
import { DialAction } from '@/components/workspace/dial-action';
import { WhatsappIcon } from '@/components/icons/whatsapp-icon';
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
}: {
  detail: MobileLeadDetail | null;
  open: boolean;
  onClose: () => void;
  members: readonly AssigneeMember[];
  crmAllowedFlowIds: string[] | null;
}) {
  const [render, setRender] = useState(open && !!detail);
  const [closing, setClosing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [prev, setPrev] = useState({ open, detail });
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<number>(0);
  const pushedEditorRef = useRef<string | null>(null);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const [checkboxSaving, setCheckboxSaving] = useState<string | null>(null);
  const dragRef = useRef<{ startY: number; dy: number; dragging: boolean }>({
    startY: 0,
    dy: 0,
    dragging: false,
  });

  // Open/close transitions use the render-phase adjustment pattern
  // (compare + set during render, never synchronously in an effect):
  // opening mounts instantly, closing plays the slide-down first.
  if (prev.open !== open || prev.detail !== detail) {
    setPrev({ open, detail });
    if (open && detail) {
      setRender(true);
      setClosing(false);
      setExpanded(false);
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

  // Reset the active editor whenever a different lead opens.
  // Local UI state reset on external lead change (no derived data).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setActiveFieldId(null);
    pushedEditorRef.current = null;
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

  const setSheetTranslate = useCallback((dy: number) => {
    const el = sheetRef.current;
    if (el) el.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
  }, []);

  const onHandlePointerDown = useCallback((e: React.PointerEvent) => {
    dragRef.current = { startY: e.clientY, dy: 0, dragging: true };
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  }, []);
  const onHandlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragRef.current.dragging) return;
      dragRef.current.dy = e.clientY - dragRef.current.startY;
      setSheetTranslate(dragRef.current.dy);
    },
    [setSheetTranslate]
  );
  const onHandlePointerUp = useCallback(() => {
    if (!dragRef.current.dragging) return;
    const dy = dragRef.current.dy;
    dragRef.current.dragging = false;
    setSheetTranslate(0);
    if (dy > 120) onClose();
    else if (dy < -90) setExpanded(true);
  }, [onClose, setSheetTranslate]);

  if (!render || !detail) return null;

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
        ref={sheetRef}
        role="document"
        onClick={(e) => e.stopPropagation()}
        className={cn(
          styles.sheet,
          closing && styles.sheetClosing,
          expanded && styles.sheetExpanded
        )}
      >
        <div
          className={styles.handleZone}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerUp}
        >
          <span className={styles.handle} aria-hidden />
        </div>

        <div className={styles.header}>
          <span className="min-w-0 flex-1">
            <span className="text-foreground block truncate text-lg leading-tight font-bold">
              {detail.name ?? 'Unknown'}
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

        <div ref={scrollRef} className={styles.scroll}>
          <dl className="grid grid-cols-3 gap-2">
            <div className="border-border border-r pr-2">
              <dt className="text-muted-foreground text-xs">Submission Time</dt>
              <dd className="text-foreground text-sm font-semibold tabular-nums">
                {formatMobileDateTime(detail.startedAt)}
              </dd>
            </div>
            <div className="border-border border-r pr-2">
              <dt className="text-muted-foreground text-xs">Source</dt>
              <dd className="text-foreground truncate text-sm font-semibold">
                {detail.sourceLabel ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">Stage</dt>
              <dd>
                {detail.stageDisplay ? (
                  <span className="inline-flex items-center rounded-full bg-blue-600/15 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300">
                    {detail.stageDisplay}
                  </span>
                ) : (
                  <span className="text-muted-foreground text-sm">—</span>
                )}
              </dd>
            </div>
          </dl>

          <MobileAssigneeCompactRow
            editors={detail.editors}
            members={members}
            assignedDisplay={detail.assignedDisplay}
            checkboxSaving={checkboxSaving}
            onOpen={openEditorFor}
          />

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

          {detail.contactId ? (
            <div className="border-border border-b py-3">
              <LeadRecordings
                key={detail.contactId}
                contactId={detail.contactId}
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

        <div className={styles.footer}>
          <div className={styles.dialWrap}>
            <DialAction
              phone={detail.phone}
              contactId={detail.contactId}
              flowId={detail.flowIdForActions}
              runId={detail.runId}
            />
          </div>
          <MobileWhatsappButton detail={detail} />
        </div>
        {activeEditor ? (
          <ActiveFieldEditor
            editor={activeEditor}
            members={members}
            onClose={() => closeActiveEditor(activeEditor.field.id)}
          />
        ) : null}
      </div>
    </div>
  );
}

/** Visible reason when the WhatsApp button can't open a chat (null = available). */
export function whatsappUnavailableReason(
  detail: Pick<MobileLeadDetail, 'conversationId' | 'phone'>,
): string | null {
  if (detail.conversationId) return null;
  if (!isDialablePhoneNumber(detail.phone))
    return 'No valid phone number for this lead.';
  return 'No WhatsApp conversation linked for this lead yet.';
}

/** Mobile footer WhatsApp action: Inbox deep link when linked, reason toast otherwise. */
function MobileWhatsappButton({ detail }: { detail: MobileLeadDetail }) {
  const href = detail.conversationId
    ? `/inbox?c=${encodeURIComponent(detail.conversationId)}`
    : null;
  if (href) {
    return (
      <a href={href} className={styles.whatsapp}>
        <WhatsappIcon size={20} className="mr-2" aria-hidden />
        WhatsApp
      </a>
    );
  }
  const reason =
    whatsappUnavailableReason(detail) ?? 'WhatsApp is unavailable for this lead.';
  return (
    <button
      type="button"
      aria-disabled="true"
      title={reason}
      className={styles.whatsappDisabled}
      onClick={(e) => {
        e.stopPropagation();
        toast.info(reason);
      }}
    >
      <WhatsappIcon size={20} className="mr-2" aria-hidden />
      WhatsApp
    </button>
  );
}

function isLeadQualityLocked(
  editor: MobileFieldEditor,
  fallbackAllowed: string[] | null,
): boolean {
  if (!isLeadQualityField(editor.field)) return false;
  const allowed = editor.crmAllowedFlowIds ?? fallbackAllowed;
  return allowed != null && !allowed.includes(editor.flowId);
}

/** Compact Assigned To row (single line, no expandable section). */
function MobileAssigneeCompactRow({
  editors,
  members,
  assignedDisplay,
  checkboxSaving,
  onOpen,
}: {
  editors: MobileFieldEditor[];
  members: readonly AssigneeMember[];
  assignedDisplay: string | null;
  checkboxSaving: string | null;
  onOpen: (editor: MobileFieldEditor) => void;
}) {
  const assignee = editors.find(
    (e) => e.field.name.trim().toLowerCase() === 'assigned to',
  );
  if (!assignee) {
    return (
      <div className="border-border border-b py-1">
        <div
          className="text-muted-foreground flex min-h-[44px] items-center gap-3 text-sm"
          aria-label={`Assigned To: ${assignedDisplay ?? 'Unassigned'}`}
        >
          <User className="size-4 shrink-0" aria-hidden />
          <span className="shrink-0">Assigned To</span>
          <span className="text-foreground min-w-0 flex-1 truncate text-right font-semibold">
            {assignedDisplay ?? 'Unassigned'}
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="border-border border-b py-1">
      <MobileFieldRow
        editor={assignee}
        members={assignee.members ?? members}
        saving={checkboxSaving === assignee.field.id}
        onOpen={onOpen}
        leadingIcon={<User className="size-4" aria-hidden />}
        emptyText="Unassigned"
      />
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
