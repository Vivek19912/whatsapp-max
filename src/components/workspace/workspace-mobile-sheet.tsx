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
import type { AssigneeMember } from '@/lib/flows/workspace-assignee';
import { CustomCell } from '@/components/workspace/custom-cell';
import { isAssigneeField } from '@/lib/flows/workspace-assignee';
import { DialAction } from '@/components/workspace/dial-action';
import { WhatsappIcon } from '@/components/icons/whatsapp-icon';
import { TravelCrmAction } from '@/components/workspace/travel-crm-action';
import { MetaCrmSendSection } from '@/components/workspace/meta-crm-send-section';
import { LeadRecordings } from '@/components/workspace/lead-recordings';
import { formatMobileDateTime } from '@/components/workspace/workspace-mobile-list';
import type {
  MobileFieldEditor,
  MobileLeadDetail,
} from '@/components/workspace/workspace-mobile-detail';
import styles from './workspace-mobile-sheet.module.css';

function initialsFor(name: string | null, phone: string | null): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2)
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 2 ? digits.slice(-2) : '?';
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
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [render, onClose]);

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

  const whatsappHref = detail.conversationId
    ? `/inbox?c=${encodeURIComponent(detail.conversationId)}`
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
          <span
            aria-hidden
            className="bg-primary/15 text-primary flex size-12 shrink-0 items-center justify-center rounded-full text-base font-bold"
          >
            {initialsFor(detail.name, detail.phone)}
          </span>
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

        <div className={styles.scroll}>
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

          <SheetSection
            icon={<User className="size-4" aria-hidden />}
            title="Assigned User"
            action={
              <span className="text-foreground text-sm font-semibold">
                {detail.assignedDisplay ?? 'Unassigned'}
              </span>
            }
          >
            <AssigneeEditor
              editors={detail.editors}
              members={members}
              crmAllowedFlowIds={crmAllowedFlowIds}
            />
          </SheetSection>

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
                .map((ed) => (
                  <div
                    key={ed.field.id}
                    className="flex items-center justify-between gap-3 py-2"
                  >
                    <span className="text-muted-foreground shrink-0 text-sm">
                      {ed.labelOverride ?? ed.field.name}
                    </span>
                    <span className="min-w-0 flex-1 text-right">
                      <CustomCell
                        flowId={ed.flowId}
                        runId={ed.runId}
                        field={ed.field}
                        stored={ed.stored}
                        canEdit={ed.canEdit}
                        onSaved={ed.onSaved}
                        members={ed.members ?? members}
                        crmAllowedFlowIds={
                          ed.crmAllowedFlowIds ?? crmAllowedFlowIds
                        }
                        onEditIntercept={ed.onEditIntercept}
                        saveAssignee={ed.saveAssignee}
                      />
                    </span>
                  </div>
                ))}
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
          {whatsappHref ? (
            <a href={whatsappHref} className={styles.whatsapp}>
              <WhatsappIcon size={20} className="mr-2" aria-hidden />
              WhatsApp
            </a>
          ) : (
            <button
              type="button"
              disabled
              className={styles.whatsappDisabled}
              title="No conversation linked"
            >
              WhatsApp
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Assigned-user editor row: renders the assignee CustomCell (same permissions as the table). */
function AssigneeEditor({
  editors,
  members,
  crmAllowedFlowIds,
}: {
  editors: MobileFieldEditor[];
  members: readonly AssigneeMember[];
  crmAllowedFlowIds: string[] | null;
}) {
  const assignee = editors.find(
    (e) => e.field.name.trim().toLowerCase() === 'assigned to'
  );
  if (!assignee)
    return <p className="text-muted-foreground text-sm">Unassigned</p>;
  return (
    <CustomCell
      flowId={assignee.flowId}
      runId={assignee.runId}
      field={assignee.field}
      stored={assignee.stored}
      canEdit={assignee.canEdit}
      onSaved={assignee.onSaved}
      members={assignee.members ?? members}
      crmAllowedFlowIds={assignee.crmAllowedFlowIds ?? crmAllowedFlowIds}
      onEditIntercept={assignee.onEditIntercept}
      saveAssignee={assignee.saveAssignee}
    />
  );
}
