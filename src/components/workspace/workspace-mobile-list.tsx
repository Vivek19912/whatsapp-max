'use client';

import { memo } from 'react';
import { ChevronRight, Phone } from 'lucide-react';

import { cn } from '@/lib/utils';
import { WorkspacePagination } from '@/components/workspace/workspace-pagination';
import { formatPhoneForDisplay } from '@/lib/whatsapp/phone-utils';
import type { SelectChip } from '@/lib/flows/workspace-select-chips';

/**
 * Normalized row for the mobile Workspace lead list. Both table
 * modes (individual flow/Meta tables and the All Meta Leads view)
 * map to this shape in the page — the list itself never reaches
 * into payloads, so it cannot disagree with the desktop table.
 */
export interface MobileLeadListItem {
  runId: string;
  contactId: string | null;
  name: string | null;
  phone: string | null;
  /** ISO submission timestamp (row.startedAt). */
  startedAt: string;
  /** Display stage ("New Lead", "Contacted", …) or null when unset. */
  stage: string | null;
  /**
   * Resolved chip for the stage (same resolver as the desktop
   * dropdown/table). Null → existing neutral blue pill, so unknown
   * or custom-unmapped stages render exactly as before.
   */
  stageChip?: SelectChip | null;
}

/** "Dec 8, 10:55 AM" — explicit parts so list order never depends on locale. */
export function formatMobileDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  let hours = d.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${months[d.getMonth()]} ${d.getDate()}, ${hours}:${minutes} ${ampm}`;
}

const MobileLeadRow = memo(function MobileLeadRow({
  item,
  listNumber,
  selected,
  highlighted,
  onSelect,
}: {
  item: MobileLeadListItem;
  /** 1-based serial number within the current filtered/sorted list. */
  listNumber: number;
  selected: boolean;
  highlighted: boolean;
  onSelect: (runId: string) => void;
}) {
  return (
    <button
      type="button"
      data-contact-id={item.contactId ?? undefined}
      onClick={() => onSelect(item.runId)}
      aria-label={`Open lead ${item.name ?? item.phone ?? item.runId}`}
      className={cn(
        'border-border bg-card flex w-full items-center gap-3 rounded-xl border px-3 py-3 text-left',
        'active:bg-accent/60 transition-colors',
        selected && 'border-primary/60 ring-primary/40 ring-1',
        highlighted && 'border-l-4 border-l-blue-500'
      )}
    >
      <span
        aria-hidden
        className="text-muted-foreground w-6 shrink-0 self-center text-center text-sm font-medium tabular-nums"
      >
        {listNumber}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-[15px] leading-snug font-semibold">
          {item.name ?? 'Unknown'}
        </span>
        <span className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-[13px]">
          <Phone className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate tabular-nums">
            {item.phone ? formatPhoneForDisplay(item.phone) : '—'}
          </span>
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        {item.stage ? (
          item.stageChip ? (
            <span
              className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
              style={{
                backgroundColor: item.stageChip.background,
                color: item.stageChip.color,
              }}
            >
              {item.stage}
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full bg-blue-600/15 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300">
              {item.stage}
            </span>
          )
        ) : null}
        <span className="text-muted-foreground text-xs tabular-nums">
          {formatMobileDateTime(item.startedAt)}
        </span>
      </span>
      <ChevronRight
        className="text-muted-foreground size-5 shrink-0"
        aria-hidden
      />
    </button>
  );
});

export function WorkspaceMobileList({
  items,
  selectedRunId,
  highlightContactId,
  onSelect,
  startIndex = 0,
}: {
  items: readonly MobileLeadListItem[];
  selectedRunId: string | null;
  highlightContactId: string | null;
  onSelect: (runId: string) => void;
  /** Zero-based offset of the first item (page * pageSize), so serial
      numbers stay sequential across pagination over the same
      filtered/sorted list. */
  startIndex?: number;
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground px-1 text-[13px]">
        Tap a lead to view details, make a call, or send a WhatsApp message.
      </p>
      {items.map((item, index) => (
        <MobileLeadRow
          key={item.runId}
          item={item}
          listNumber={startIndex + index + 1}
          selected={selectedRunId === item.runId}
          highlighted={
            highlightContactId !== null && item.contactId === highlightContactId
          }
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

/**
 * Mobile pagination: the shared WorkspacePagination footer with a
 * mobile-specific element name, so source-level layout contracts
 * for the desktop table keep referring to the desktop instance.
 */
export function WorkspaceMobilePagination(
  props: React.ComponentProps<typeof WorkspacePagination>
) {
  return <WorkspacePagination {...props} />;
}
