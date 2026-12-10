'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import localFont from 'next/font/local';
import Link from 'next/link';
import { toast } from 'sonner';
import { Inbox, Info, Table2, GripVertical } from 'lucide-react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  WorkspacePageHeader,
  WorkspaceSearchField,
  WorkspaceTableSelector,
} from '@/components/workspace/workspace-header';
import { WorkspaceActionsMenu } from '@/components/workspace/workspace-actions-menu';
import { MetaExportDialog } from '@/components/workspace/meta-export-dialog';
import { WorkspaceFollowupKpis } from '@/components/workspace/workspace-followup-kpis';
import {
  TableHScrollbar,
  useShiftWheel,
  useTableFreezeMetrics,
} from '@/components/workspace/table-scrollbars';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { handleExpiredSessionResponse } from '@/lib/auth/expired-session';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceRealtime } from '@/hooks/use-workspace-realtime';
import type { WorkspaceField } from '@/lib/flows/workspace-fields';
import {
  isAssigneeField,
  type AssigneeMember,
} from '@/lib/flows/workspace-assignee';
import {
  ALL_ASSIGNEES,
  buildWorkspaceTableQuery,
  columnFiltersRequestKey,
  emptyColumnFilters,
  hasActiveWorkspaceFilters,
  intersectFollowUpRanges,
  serializeAssigneeSelection,
  type WorkspaceAssigneeSelection,
  type WorkspaceColumnFilters,
} from '@/lib/flows/workspace-filters';
import { AddColumnDialog } from '@/components/workspace/add-column-dialog';
import { ColumnsMenu } from '@/components/workspace/columns-menu';
import { FlowAnswerCell } from '@/components/workspace/flow-answer-cell';
import { TravelCrmSettings } from '@/components/workspace/travel-crm-settings';
import { CustomCell } from '@/components/workspace/custom-cell';
import {
  ActiveFilterChips,
  WorkspaceFilters,
  type ActiveColumnSectionKey,
  type AppliedDateFilter,
} from '@/components/workspace/workspace-filters';
import { ColumnResizeHandle } from '@/components/workspace/column-resize-handle';
import { HiddenRowsMenu } from '@/components/workspace/hidden-rows-menu';
import { RowActionsMenu } from '@/components/workspace/row-actions-menu';
import { TravelCrmAction } from '@/components/workspace/travel-crm-action';
import { MetaCrmSendSection } from '@/components/workspace/meta-crm-send-section';
import { DialAction } from '@/components/workspace/dial-action';
import { WorkspacePagination } from '@/components/workspace/workspace-pagination';
import {
  columnWidthStyle,
  defaultColumnWidthsForFields,
  isWideTextColumnName,
} from '@/lib/flows/workspace-column-widths';
import {
  excludeHiddenRows,
  orderPinnedFirst,
  type HiddenRowInfo,
} from '@/lib/flows/workspace-row-prefs';
import { formatColumnLabel } from '@/lib/flows/column-label';
import {
  isRenamableMetaColumn,
  metaDefaultHiddenColumnIds,
  metaHeaderLabelKey,
  resolveMetaHeaderDisplayLabel,
} from '@/lib/meta-lead-ads/header-labels';
import { MetaColumnHeaderMenu } from '@/components/workspace/meta-header-menu';
import { MetaTableSheetsDialog } from '@/components/workspace/meta-table-sheets-dialog';
import { TableAssignmentDialog } from '@/components/workspace/table-assignment-dialog';
import { ScheduleFollowupDialog } from '@/components/workspace/schedule-followup-dialog';
import {
  isWorkspaceFollowupFieldName,
  kpiBucketRange,
  localDayWindow,
  localDayWindowOffset,
  type FollowupKpiBucket,
} from '@/lib/followups/workspace-link';
import { AllMetaFollowupKpis } from '@/components/workspace/workspace-followup-kpis';
import {
  ALL_META_LEADS_ID,
  ALL_META_LEADS_LABEL,
  buildAllMetaLeadsQuery,
  isAllMetaLeadsId,
  type AllMetaFormAnswer,
} from '@/lib/workspace/all-meta-leads';
import { AllMetaAnswersCell } from '@/components/workspace/all-meta-answers-cell';
import {
  AllMetaLeadsView,
  allRowField,
  businessFallback,
} from '@/components/workspace/all-meta-leads-view';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

/**
 * Workspace-only typeface (DM Sans). Applied to the page root so
 * the rest of the application keeps its own font — nothing global
 * changes.
 */
const dmSans = localFont({
  src: '../../fonts/dm-sans-latin-wght-normal.woff2',
  weight: '400 700',
});
import {
  headerTextColor,
  assignHeaderBackgrounds,
} from '@/lib/flows/header-colors';
import {
  customFieldVisId,
  DISPLAY_EXCLUDED_COLUMN_KEYS,
  flowColumnVisId,
  ROW_VIS_ID,
} from '@/lib/flows/workspace-visibility';
import {
  ACTIONS_ORDER_ID,
  buildDefaultOrderIds,
  dialOrderId,
  flowOrderId,
  mergeColumnOrder,
  useWorkspaceColumnOrder,
  type ColumnOrderEntry,
} from '@/lib/flows/workspace-column-order';
import {
  CALL_STATUS_OPTIONS,
  FOLLOW_UP_STATUS_OPTIONS,
  isLeadQualityField,
  isLeadReceivedField,
  LEAD_TYPE_OPTIONS,
  orderBusinessColumns,
  receivedDefaultLabel,
  STAGE_OPTIONS,
} from '@/lib/flows/workspace-defaults';
import { LEAD_QUALITY_TOOLTIP } from '@/lib/meta-crm/lead-quality';
import { adSourcePlatform } from '@/lib/flows/workspace-ad-source';
import {
  DEFAULT_WORKSPACE_PAGE_SIZE,
  applyWorkspacePageSizeChange,
  normalizeWorkspacePageSize,
  workspaceRowNumber,
  type WorkspacePageSize,
} from '@/lib/flows/workspace-pagination';
import { adjacentNavChoice } from '@/components/workspace/workspace-mobile-navigation';
import type {
  FlowTableColumn,
  FlowTablePayload,
  FlowTableRow,
  FlowTableView,
} from '@/lib/flows/flow-tables';
import {
  flowColumnRenderKey,
  flowDisplayName,
  findWorkspaceRowForContact,
  resolveFlowAnswers,
  resolveAttachmentUrl,
  type LocateContactResponse,
} from '@/lib/flows/flow-tables';
import {
  cleanHiddenTableIds,
  visibleWorkspaceTables,
} from '@/lib/flows/workspace-hidden-tables';
import { formatPhoneForDisplay } from '@/lib/whatsapp/phone-utils';
import {
  applyVisibility,
  useWorkspaceVisibility,
} from '@/lib/flows/workspace-visibility';
import {
  loadSelectedFlowId,
  resolveInitialFlowId,
  saveSelectedFlowId,
} from '@/lib/flows/workspace-selected-flow';
import { EmptyState } from '@/components/dashboard/empty-state';
import { Skeleton } from '@/components/dashboard/skeleton';
import { LeadRecordings, formatDateTime, formatMetaYesNo } from '@/components/workspace/lead-recordings';
import { useIsMobile } from '@/hooks/use-is-mobile';
import {
  WorkspaceMobileList,
  WorkspaceMobilePagination,
  type MobileLeadListItem,
} from '@/components/workspace/workspace-mobile-list';
import { WorkspaceMobileSheet } from '@/components/workspace/workspace-mobile-sheet';
import {
  buildMobileLeadDetail,
  type MobileLeadDetail,
} from '@/components/workspace/workspace-mobile-detail';
import type { AllMetaViewRow } from '@/components/workspace/all-meta-leads-view';
import { displayWorkspaceValue } from '@/lib/flows/workspace-fields';
import {
  defaultBusinessValue,
  isStageField,
} from '@/lib/flows/workspace-defaults';
import { getSelectChip } from '@/lib/flows/workspace-select-chips';

interface FlowOption {
  id: string;
  name?: string | null;
}

interface AllMetaLeadsRow {
  runId: string;
  flowId: string;
  flowName: string | null;
  tableName: string;
  metaLeadId: string | null;
  formId: string | null;
  contactId: string | null;
  conversationId: string | null;
  name: string | null;
  phone: string | null;
  startedAt: string;
  lastAdvancedAt: string | null;
  source: string | null;
  formAnswers: AllMetaFormAnswer[];
  assignedTo: string | null;
  type: string | null;
  stage: string | null;
  callStatus: string | null;
  followUpStatus: string | null;
  nextFollowUp: string | null;
  fieldIds: {
    assignedTo: string | null;
    type: string | null;
    stage: string | null;
    callStatus: string | null;
    followUpStatus: string | null;
    nextFollowUp: string | null;
  };
  metaDetails: {
    metaLeadId: string | null;
    formId: string | null;
    adId: string | null;
    adName: string | null;
    campaignName: string | null;
    isOrganic: boolean | null;
    metaCreatedTime: string | null;
    phoneNumberVerified: string | null;
  } | null;
  sourceUrl?: string | null;
}

interface AllMetaLeadsTable {
  flowId: string;
  flowName: string | null;
  tableName: string;
  formId: string | null;
  formName: string | null;
  enabled: boolean | null;
}

interface AllMetaLeadsPayload {
  meta: {
    total: number;
    assignedTotal: number;
    tablesCount: number;
    page: number;
    pageSize: number;
    filters: {
      dateFrom: string | null;
      dateTo: string | null;
      assignee: string;
      tableId: string | null;
    };
  };
  tables: AllMetaLeadsTable[];
  rows: AllMetaLeadsRow[];
  customValues: Record<string, Record<string, string | null>>;
  fieldsByFlow: Record<
    string,
    | Array<{
        id: string;
        name: string;
        field_type: string;
        options: string[] | null;
        default_value: string | null;
      }>
    | undefined
  >;
  mediaByConversation: Record<
    string,
    Array<{
      contentText: string | null;
      mediaUrl: string | null;
      contentType: string | null;
    }>
  >;
  latestRecordingByContact: Record<
    string,
    {
      id: string;
      contact_id: string;
      duration_seconds: number | null;
      recorded_at: string | null;
      created_at: string;
      file_name: string | null;
      uploader_name: string | null;
    }
  >;
}

type SelectedLead =
  | (FlowTableRow & { originFlowId?: string; originTableName?: string })
  | (AllMetaLeadsRow & { originFlowId: string; originTableName: string });

const VIEWS: Array<{ id: Exclude<FlowTableView, 'all'>; label: string }> = [
  { id: 'completed', label: 'Completed' },
  { id: 'incomplete', label: 'Incomplete' },
];

import { LatestRecordingCell } from '@/components/workspace/latest-recording-cell';

function StatusBadge({ status }: { status: FlowTableRow['status'] }) {
  const completed = status === 'completed';
  return (
    <Badge
      variant="outline"
      className={cn(
        'gap-1.5 text-xs font-normal',
        completed
          ? 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400'
          : 'border-amber-500/40 text-amber-600 dark:text-amber-400'
      )}
    >
      <span
        className={cn(
          'size-1.5 rounded-full',
          completed ? 'bg-emerald-500' : 'bg-amber-500'
        )}
      />
      {completed ? 'Completed' : 'Incomplete'}
    </Badge>
  );
}

/**
 * Plain-text content for one flow (non-custom) table cell. Empty
 * values render BLANK (never a dash placeholder) — display-only;
 * the underlying row data is untouched.
 *
 * Dispatch is by column identity (system vs flow-derived), never
 * by key text alone: a flow question may legally share its key
 * with a system column (e.g. var_key "name" beside the system
 * WhatsApp Name column). The system slot always shows the
 * canonical WhatsApp contact value; the flow slot always shows
 * that question's submitted answer — the two never leak into
 * each other.
 */
export function cellText(row: FlowTableRow, column: FlowTableColumn): string {
  if (column.system) {
    switch (column.key) {
      case 'name':
        return row.name ?? '';
      case 'phone':
        // Display-only: clearly Indian +91 numbers render as their
        // 10-digit mobile number; everything else (and storage,
        // search, messaging) keeps the canonical value.
        return formatPhoneForDisplay(row.phone);
      case 'submission_time':
        return formatDateTime(row.startedAt);
      case 'status':
        return row.status === 'completed' ? 'Completed' : 'Incomplete';
      case 'latest_recording':
        // Rendered by LatestRecordingCell (audio player), never as
        // text — empty here so text fallbacks stay blank, not stale.
        return '';
    }
  }
  return row.answers[column.key] ?? '';
}

/**
 * Sortable Workspace header cell (drag-and-drop column reordering).
 *
 * One useSortable registration per header: the TH itself is the
 * droppable node (pinned columns pass `disabled`, so they can
 * never be dragged or receive drops), while ONLY the small grip
 * button carries the drag listeners — resize handles, rename
 * menus, dropdowns, inputs, and Dial buttons never start a drag.
 *
 * No transform animation is applied to the TH: CSS transforms are
 * unreliable on table-cell display types, and moving DOM mid-drag
 * would fight the frozen No./Name offsets. Instead the dragged
 * header dims, the drop target shows a thin insertion bar, and a
 * DragOverlay carries the floating preview — the grid never jumps.
 * Dial helpers render via `dialAfter`, OUTSIDE the sortable node,
 * so they can never detach from their Phone column.
 */
function SortableWorkspaceHeaderCell({
  id,
  label,
  disabled,
  onHeaderNode,
  className,
  style,
  scope,
  showInsertionBar,
  dialAfter,
  children,
}: {
  id: string;
  /** Human label for the handle's accessible name. */
  label: string;
  /** Pinned columns and viewers: fully inert (no drag, no drop). */
  disabled: boolean;
  /** Ref callback for width measurement (frozen No./Name). */
  onHeaderNode?: (el: HTMLTableCellElement | null) => void;
  className?: string;
  style?: React.CSSProperties;
  scope?: 'col';
  /** True while another column hovers this one mid-drag. */
  showInsertionBar: boolean;
  /** Attached helper (Dial) — outside the sortable node. */
  dialAfter?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useSortable({
    id,
    disabled,
  });
  const setRefs = (el: HTMLTableCellElement | null) => {
    setNodeRef(el);
    onHeaderNode?.(el);
  };
  return (
    <Fragment>
      <TableHead
        ref={setRefs}
        scope={scope}
        className={cn(className, 'group/th', isDragging && 'opacity-40')}
        style={style}
      >
        {!disabled && (
          <button
            type="button"
            {...attributes}
            {...listeners}
            aria-label={`Drag ${label} column to reorder`}
            title={`Drag to reorder ${label}`}
            onClick={(e) => e.stopPropagation()}
            className="text-muted-foreground/50 hover:text-foreground hover:bg-muted focus-visible:ring-ring mr-1 inline-flex h-5 w-4 shrink-0 cursor-grab items-center justify-center rounded align-middle opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:outline-none active:cursor-grabbing"
          >
            <GripVertical className="size-3.5" aria-hidden />
          </button>
        )}
        {children}
        {showInsertionBar && (
          <span
            aria-hidden
            className="bg-primary pointer-events-none absolute top-1 bottom-1 left-0 w-0.5 rounded-full"
          />
        )}
      </TableHead>
      {dialAfter}
    </Fragment>
  );
}

/**
 * Edge auto-scroll for column dragging. The Workspace viewport
 * uses overflow-x-hidden with programmatic scrolling, so dnd-kit
 * cannot auto-scroll it: while a drag is active, a pointermove
 * listener tracks the edge zone and a rAF loop nudges scrollLeft.
 * Only runs mid-drag; the Shift+wheel and trackpad handlers are
 * untouched.
 */
function useColumnDragAutoscroll(
  viewportRef: React.RefObject<HTMLDivElement | null>,
  dragging: boolean
) {
  useEffect(() => {
    if (!dragging) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const ZONE_PX = 56;
    const SPEED_PX = 14;
    let edge: -1 | 0 | 1 = 0;
    let raf = 0;
    const onMove = (e: PointerEvent) => {
      const rect = viewport.getBoundingClientRect();
      if (e.clientX < rect.left + ZONE_PX) edge = -1;
      else if (e.clientX > rect.right - ZONE_PX) edge = 1;
      else edge = 0;
    };
    const tick = () => {
      if (edge !== 0) viewport.scrollLeft += edge * SPEED_PX;
      raf = requestAnimationFrame(tick);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    raf = requestAnimationFrame(tick);
    return () => {
      window.removeEventListener('pointermove', onMove);
      cancelAnimationFrame(raf);
    };
  }, [viewportRef, dragging]);
}

export default function WorkspacePage() {
  const { accountId, accountRole, canEditSettings, canSendMessages, isOwner } =
    useAuth();
  // Plus verification §3: workspace_enabled=false denies Workspace UI (server also 403s).
  const [workspaceDenied, setWorkspaceDenied] = useState(false);
  useEffect(() => {
    if (accountRole !== 'agent') return;
    let cancelled = false;
    fetch('/api/plus-workspace/access', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const json = (await res.json().catch(() => null)) as {
          access?: { workspace_enabled?: boolean };
        } | null;
        if (!cancelled && json?.access?.workspace_enabled === false) setWorkspaceDenied(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [accountRole]);
  // Agents see Workspace Meta leads according to their View All
  // Conversations grant (server-enforced per table): with it, all
  // account leads; without it, only their own assigned leads. Inbox
  // assignment + Manage Assignments stay separate.
  const isAgent = accountRole === 'agent';
  // Mobile-only Workspace layout (lead list + bottom sheet) below the
  // Tailwind `md` breakpoint. Tablet and desktop keep the table.
  const isMobile = useIsMobile();
  // Manage Assignments grant (same permission as Inbox reassignment):
  // agents holding it may reassign Workspace Meta leads to any
  // salesperson. Fetched once; owner/admin always allowed (true).
  const [canManageAssignments, setCanManageAssignments] = useState(
    accountRole === 'owner' || accountRole === 'admin'
  );
  useEffect(() => {
    let cancelled = false;
    if (accountRole === 'owner' || accountRole === 'admin') {
      setCanManageAssignments(true);
      return;
    }
    if (accountRole !== 'agent') return;
    (async () => {
      try {
        const res = await fetch('/api/account/agent-permissions/me', {
          cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (!cancelled && res.ok) {
          setCanManageAssignments(data?.can_manage_assignments === true);
        }
      } catch {
        // Fail closed: keep reassignment disabled on lookup failure.
        if (!cancelled) setCanManageAssignments(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accountRole]);
  const [flows, setFlows] = useState<FlowOption[] | null>(null);
  const [flowsError, setFlowsError] = useState<string | null>(null);
  const [flowId, setFlowId] = useState<string | null>(null);
  // Owner-managed hidden tables (account-wide, migration 168).
  // Visibility-only: hidden tables keep receiving leads; the
  // selector simply filters them out until restored. Any member
  // reads the set; only the owner writes it.
  const [hiddenTableIds, setHiddenTableIds] = useState<ReadonlySet<string>>(
    new Set()
  );
  const [savingHiddenTables, setSavingHiddenTables] = useState(false);
  const [view, setView] = useState<FlowTableView>('completed');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState<WorkspacePageSize>(
    DEFAULT_WORKSPACE_PAGE_SIZE
  );
  // KPI card filter for the Leads table: a single active bucket (or
  // null for no KPI filtering). The bucket maps to a follow-up
  // datetime range that is AND-ed with the existing search, assignee,
  // date and column filters server-side.
  const [kpiBucket, setKpiBucket] = useState<FollowupKpiBucket | null>(null);
  // Noun phrases for the active-filter indicator ("Showing 8 overdue leads").
  const KPI_BUCKET_NOUNS: Record<FollowupKpiBucket, string> = {
    overdue: 'overdue leads',
    today: 'leads due today',
    tomorrow: 'leads due tomorrow',
    upcoming: 'upcoming leads',
  };
  // KPI-specific empty states (spec wording) for the Leads table.
  const KPI_EMPTY_TITLES: Record<FollowupKpiBucket, string> = {
    overdue: 'No overdue follow-ups.',
    today: 'No follow-ups scheduled for today.',
    tomorrow: 'No follow-ups scheduled for tomorrow.',
    upcoming: 'No upcoming follow-ups.',
  };
  const [payload, setPayload] = useState<FlowTablePayload | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [tableError, setTableError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedLead | null>(null);
  // All Meta Leads virtual combined view (first selector option).
  // Virtual id, never a real flow: rows carry their originating flowId
  // + runId and every action operates on the original. Hidden +
  // disabled forms still contribute leads (backend includes all Meta
  // flows); no duplicate rows, no copies, no flow/run rewrites.
  const [allPayload, setAllPayload] = useState<AllMetaLeadsPayload | null>(
    null
  );
  const [allLoadedKey, setAllLoadedKey] = useState<string | null>(null);
  const [allTableError, setAllTableError] = useState<string | null>(null);
  const [allTableFilter, setAllTableFilter] = useState<string | null>(null);
  const [allStageFilter, setAllStageFilter] = useState<string[]>([]);
  const [allTypeFilter, setAllTypeFilter] = useState<string[]>([]);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [addColumnOpen, setAddColumnOpen] = useState(false);
  // Per-table Google Sheets configuration dialog (Meta Lead Ads
  // tables only; Flow Tables never see it). The dialog component
  // stays mounted so the saved configuration, import workflow,
  // and backend functionality are preserved — only the visible
  // Workspace toolbar entry points were removed.
  const [sheetDialogOpen, setSheetDialogOpen] = useState(false);
  const [assignmentDialogOpen, setAssignmentDialogOpen] = useState(false);
  const [assignmentViewMode, setAssignmentViewMode] = useState(false);
  // Per-table Travel CRM defaults dialog (controlled from the
  // Workspace actions menu with separate view / edit entries).
  const [travelDialogOpen, setTravelDialogOpen] = useState(false);
  const [travelViewMode, setTravelViewMode] = useState(false);
  // Export Excel dialog for Meta tables (opened from the Settings
  // menu; starts at Step 1 Filters every time via the dialog's
  // open reset). Never offered for WhatsApp Flow tables.
  const [exportOpen, setExportOpen] = useState(false);
  const [editingField, setEditingField] = useState<WorkspaceField | null>(null);
  // Workspace filters (Date over Submission Time + Assigned To over
  // the live roster). Applied state only — the panel owns its
  // draft. Both are server-side: they ride the table request, so
  // pagination, views, search, visibility, and ordering are
  // preserved on the FILTERED set.
  const [appliedDate, setAppliedDate] = useState<AppliedDateFilter | null>(
    null
  );
  const [appliedAssignee, setAppliedAssignee] =
    useState<WorkspaceAssigneeSelection>(ALL_ASSIGNEES);
  // Applied five-column filters (null-safe empty default). Rides
  // the table request like date/assignee — server-side, so
  // pagination, counts, views, search, pin/hide, and ordering all
  // compose by construction.
  const [appliedColumns, setAppliedColumns] = useState<WorkspaceColumnFilters>(
    () => emptyColumnFilters()
  );
  // Header background overrides by stable visibility id
  // (`core:row`, `flow:<key>`, `custom:<uuid>`, `lead_source`).
  // Server-persisted per (account, flow); defaults resolve in
  // code, so visibility changes never disturb colors.
  const [headerColors, setHeaderColors] = useState<Record<string, string>>({});
  // Meta Lead Ads custom header names, keyed by the same stable
  // visibility id (`flow:<key>`). Applies ONLY to virtual Meta
  // tables (see the fetch + render guards below) — Flow Tables
  // never read or write this map.
  const [headerLabels, setHeaderLabels] = useState<Record<string, string>>({});
  // Column widths by stable visibility id. Absent = natural width
  // (current visuals are the initial state). Server-persisted per
  // (account, flow), independent of visibility and filters — never
  // part of the table request key, so resizing never refetches.
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  // Active resize drag (viewport-level select-none while set).
  const [resizingKey, setResizingKey] = useState<string | null>(null);
  // Row pin/hide prefs (per user per flow, migration 117). Pinned
  // run ids float to the top; hidden rows (with lead name/phone
  // for the restore panel) leave the rendered table. The server
  // applies the same rules post-migration, so these double as the
  // optimistic layer (instant feedback, rolled back on failure).
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(new Set());
  const [hiddenRows, setHiddenRows] = useState<HiddenRowInfo[]>([]);
  // In-flight row-pref requests by run id ('__all__' = bulk
  // restore): guards against duplicate taps while pending.
  const [rowActionPending, setRowActionPending] = useState<ReadonlySet<string>>(
    new Set()
  );
  // Live account roster for the "Assigned To" column — the SAME
  // source as Settings → Team Members (GET /api/account/members,
  // RLS-scoped to this account). Fetched once per page mount so a
  // newly added teammate appears with no code change; a removed
  // teammate simply stops being listed. Stored cells keep stable
  // user_ids — names resolve at render from this list.
  const [teamMembers, setTeamMembers] = useState<AssigneeMember[]>([]);
  // Optimistic custom-cell overrides, keyed by request so a stale
  // edit can never leak into a newer fetch (no effect needed —
  // mismatched keys are simply ignored on read).
  const [valueOverrides, setValueOverrides] = useState<{
    key: string | null;
    map: Record<string, Record<string, string | null>>;
  }>({ key: null, map: {} });

  // Refresh token for the Meta CRM preview: incremented after a
  // quality-status save so the drawer section refetches the
  // backend-generated payload for the NEW status. Server state is
  // the source of truth — the preview survives refresh by
  // re-assembly from the DB.
  const [crmPreviewBump, setCrmPreviewBump] = useState(0);

  // Table Assignments deep-link (?table=<flowId>): the management
  // page navigates here with an explicit table, including hidden
  // ones. The param is read inside the flows effect (no hook dep —
  // the effect re-runs on account/agent change, and cross-route
  // navigation always remounts this page). Validated against the
  // account's own flow list below; absent or foreign values change
  // nothing.
  const explicitTableRef = useRef<string | null>(null);

  // Account-scoped flow list (same source as the rest of the app).
  // The initial selection is the remembered flow for this account
  // when it is still listed, else the first flow — resolved in the
  // same flush as the list itself, so the table request derives
  // from the remembered id and its data is the first (and only)
  // fetch: no wrong-flow flash. Re-runs only when the account
  // changes, so a previous account's selection never carries over;
  // in-session changes persist immediately via selectFlow below.
  useEffect(() => {
    if (accountId === null) return;
    const ctrl = new AbortController();
    // Agents list Meta tables via the scoped endpoint (View All
    // agents see every table; others see only tables with their own
    // assigned leads); everyone else lists every flow.
    const flowsUrl = isAgent ? '/api/workspace/my-tables' : '/api/flows';
    fetch(flowsUrl, { signal: ctrl.signal, cache: 'no-store' })
      .then(async (res) => {
        // Expired/invalid session: clear client auth state and go to
        // the existing sign-in page instead of showing a raw 401 on
        // the Workspace. Any other status keeps its current handling
        // (403, validation, and 5xx never redirect).
        if (handleExpiredSessionResponse(res)) return;
        if (!res.ok) throw new Error(`Couldn't load flows (${res.status})`);
        const json = (await res.json()) as {
          flows?: Array<{ id: string; name?: string | null }>;
          tables?: Array<{ flow_id: string; name: string | null }>;
        };
        const list = isAgent
          ? (json.tables ?? []).map((t) => ({
              id: t.flow_id,
              name: t.name ?? null,
            }))
          : (json.flows ?? []).map((f) => ({ id: f.id, name: f.name ?? null }));
        if (ctrl.signal.aborted) return;
        setFlows(list);
        // An explicit ?table= deep-link (e.g. from Table Assignments)
        // wins over the remembered selection when it names one of
        // this account's own flows — hidden tables included.
        const tableParam =
          typeof window === 'undefined'
            ? null
            : new URLSearchParams(window.location.search).get('table');
        const deepLinked =
          tableParam && list.some((f) => f.id === tableParam)
            ? tableParam
            : null;
        if (deepLinked) {
          explicitTableRef.current = deepLinked;
          setFlowId(deepLinked);
          saveSelectedFlowId(accountId, deepLinked);
          setPage(0);
          setSelected(null);
          return;
        }
        // All Meta Leads is always the first selector option (virtual
        // combined view, never hidden). Default to it for fresh users;
        // remembered selections (including All) win when still listed.
        setFlowId(
          resolveInitialFlowId(
            [
              ALL_META_LEADS_ID,
              ...visibleWorkspaceTables(list, hiddenTableIdsRef.current).map(
                (f) => f.id
              ),
            ],
            loadSelectedFlowId(accountId)
          )
        );
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setFlowsError(
          err instanceof Error ? err.message : "Couldn't load flows."
        );
        setFlows([]);
      });
    return () => ctrl.abort();
  }, [accountId, isAgent]);

  // Owner-managed hidden tables (account-wide). Best-effort like
  // the prefs reads above: a failure leaves the full list visible.
  // A ref mirrors the state for the flows fetch above (which must
  // not re-run when the hidden set arrives later — the fallback
  // effect below handles a selected table that turns out hidden).
  const hiddenTableIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    hiddenTableIdsRef.current = hiddenTableIds;
  }, [hiddenTableIds]);
  useEffect(() => {
    if (accountId === null) return;
    const ctrl = new AbortController();
    fetch('/api/workspace/hidden-tables', {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          hidden?: unknown;
        } | null;
        if (ctrl.signal.aborted) return;
        setHiddenTableIds(cleanHiddenTableIds(json?.hidden));
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [accountId]);

  // Tables shown in the normal dropdown (hidden ones stay out).
  const visibleFlows = useMemo(
    () =>
      flows === null ? null : visibleWorkspaceTables(flows, hiddenTableIds),
    [flows, hiddenTableIds]
  );

  // A selected table that becomes hidden (or disappears) falls
  // back to the first visible table — the Workspace never sits on
  // a hidden selection. Hidden tables keep receiving leads; only
  // the selector filters them. When nothing is visible, the
  // selection clears (the Manage Options popup stays available
  // for restoring). The All Meta Leads virtual view is never hidden
  // and always stays selectable.
  useEffect(() => {
    if (visibleFlows === null) return;
    // An explicit ?table= deep-link pins the selection even when the
    // table is hidden — the user asked for that exact table.
    // Manual selection clears the pin (see selectFlow).
    if (
      explicitTableRef.current !== null &&
      explicitTableRef.current === flowId
    )
      return;
    if (isAllMetaLeadsId(flowId)) return;
    const ids = visibleFlows.map((f) => f.id);
    if (flowId !== null && ids.includes(flowId)) return;
    const next = ids[0] ?? null;
    setFlowId(next);
    if (next !== null) saveSelectedFlowId(accountId, next);
    setPage(0);
    setSelected(null);
  }, [visibleFlows, flowId, accountId]);

  // Owner-only save for the Manage Options popup. Optimistic:
  // paint immediately, revert + toast when the server rejects.
  const handleSaveHiddenTables = useCallback(
    async (hidden: string[]) => {
      const previous = hiddenTableIds;
      const next = new Set(hidden);
      setHiddenTableIds(next);
      setSavingHiddenTables(true);
      try {
        const res = await fetch('/api/workspace/hidden-tables', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hidden }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(
            (body as { error?: string }).error ??
              'Could not save table options.'
          );
        }
        toast.success('Table options saved.');
      } catch (err) {
        setHiddenTableIds(previous);
        toast.error(
          err instanceof Error ? err.message : 'Could not save table options.'
        );
        throw err;
      } finally {
        setSavingHiddenTables(false);
      }
    },
    [hiddenTableIds]
  );

  // Column visibility preference — Settings → Meta →
  // CRM Integration → CRM Feedback, per workspace (account). Server
  // truth is the source; default ON. Best-effort: a failed fetch
  // leaves `true` so the column keeps rendering exactly as before.
  const [showLeadQualityColumn, setShowLeadQualityColumn] = useState(true);
  // CRM-eligible Workspace table ids (same settings page). Null =
  // unrestricted (never configured): every quality dropdown
  // stays editable. An explicit list locks the dropdown for rows
  // whose originating table is absent. Best-effort: a failed fetch
  // leaves null (editable), since the backend still blocks sending.
  const [crmAllowedFlowIds, setCrmAllowedFlowIds] = useState<string[] | null>(
    null
  );
  useEffect(() => {
    if (accountId === null) return;
    const ctrl = new AbortController();
    fetch('/api/integrations/meta-crm/config', {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          config?: {
            showLeadQuality?: boolean;
            allowedFlowIds?: unknown;
          } | null;
        } | null;
        if (ctrl.signal.aborted || !json || !json.config) return;
        setShowLeadQualityColumn(json.config.showLeadQuality !== false);
        setCrmAllowedFlowIds(
          Array.isArray(json.config.allowedFlowIds)
            ? json.config.allowedFlowIds.filter(
                (v): v is string => typeof v === 'string'
              )
            : null
        );
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [accountId]);

  // Assigned-To roster — same endpoint as Settings → Team Members.
  // Best-effort: a failed fetch leaves [] so Clear + Unassigned
  // still work and preserved legacy values keep rendering as-is.
  useEffect(() => {
    const ctrl = new AbortController();
    fetch('/api/account/members', { signal: ctrl.signal, cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          members?: Array<{ user_id: string; full_name?: string | null }>;
        } | null;
        if (ctrl.signal.aborted || !json || !Array.isArray(json.members))
          return;
        setTeamMembers(
          json.members
            .filter((m) => typeof m?.user_id === 'string' && m.user_id)
            .map((m) => ({
              user_id: m.user_id,
              full_name: m.full_name ?? null,
            }))
        );
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, []);

  // Header-color overrides — same account/flow scope as the
  // table itself. Best-effort: a failed fetch leaves {} so every
  // column simply paints its default pastel.
  useEffect(() => {
    if (!flowId) return;
    const ctrl = new AbortController();
    fetch(`/api/flows/${flowId}/header-colors`, {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          colors?: Record<string, string>;
        } | null;
        if (ctrl.signal.aborted || !json || typeof json.colors !== 'object')
          return;
        setHeaderColors(json.colors ?? {});
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [flowId]);

  // Column widths — same account/flow scope as the table
  // itself. Best-effort: a failed fetch leaves {} so every
  // column simply keeps its natural width.
  useEffect(() => {
    if (!flowId) return;
    const ctrl = new AbortController();
    fetch(`/api/flows/${flowId}/column-widths`, {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          widths?: Record<string, number>;
        } | null;
        if (ctrl.signal.aborted || !json || typeof json.widths !== 'object')
          return;
        const clean: Record<string, number> = {};
        for (const [key, value] of Object.entries(json.widths ?? {})) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            clean[key] = value;
          }
        }
        setColumnWidths(clean);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [flowId]);

  // Meta Lead Ads custom header names — fetched only for
  // virtual Meta tables (the route 404s everything else), so
  // Flow Tables never pay for or see this map. Best-effort: a
  // failed fetch leaves {} so every column renders its original
  // Instant Form question.
  useEffect(() => {
    setHeaderLabels({});
    if (!flowId || payload?.meta.kind !== 'meta_lead_ads') return;
    const ctrl = new AbortController();
    fetch(`/api/integrations/meta-lead-ads/flows/${flowId}/header-labels`, {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          labels?: Record<string, string>;
        } | null;
        if (ctrl.signal.aborted || !json || typeof json.labels !== 'object')
          return;
        const clean: Record<string, string> = {};
        for (const [key, value] of Object.entries(json.labels ?? {})) {
          if (typeof value === 'string' && value.trim() !== '') {
            clean[key] = value;
          }
        }
        setHeaderLabels(clean);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [flowId, payload?.meta.kind]);

  // Row pin/hide prefs — same account/flow scope as the table,
  // refetched per flow (Completed/Incomplete deliberately share
  // one configuration). Best-effort like the reads above: a
  // failure (e.g. migration 117 not yet applied) leaves empty
  // prefs, and each pin/hide/restore action surfaces its own
  // error toast — the table itself keeps working.
  const reloadRowPrefs = useCallback(async () => {
    if (!flowId) return;
    try {
      const res = await fetch(`/api/flows/${flowId}/row-prefs`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const json = (await res.json().catch(() => null)) as {
        pinned?: unknown;
        hidden?: unknown;
      } | null;
      if (!json || !Array.isArray(json.pinned) || !Array.isArray(json.hidden))
        return;
      setPinnedIds(
        new Set(
          json.pinned.filter(
            (v): v is string => typeof v === 'string' && v !== ''
          )
        )
      );
      const clean: HiddenRowInfo[] = [];
      for (const h of json.hidden) {
        if (!h || typeof h !== 'object') continue;
        const row = h as Record<string, unknown>;
        if (typeof row.flow_run_id !== 'string' || row.flow_run_id === '')
          continue;
        clean.push({
          flow_run_id: row.flow_run_id,
          name: typeof row.name === 'string' ? row.name : null,
          phone: typeof row.phone === 'string' ? row.phone : null,
        });
      }
      setHiddenRows(clean);
    } catch {
      // Best-effort: prefs stay as they were.
    }
  }, [flowId]);

  useEffect(() => {
    // A previous flow's pins/hides must never flash into the new
    // flow's table while its prefs load.
    setPinnedIds(new Set());
    setHiddenRows([]);
    if (!flowId) return;
    void reloadRowPrefs();
  }, [flowId, reloadRowPrefs]);

  // Debounced search; resets to the first page.
  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(0);
    }, 400);
    return () => window.clearTimeout(t);
  }, [search]);

  const selectFlow = useCallback(
    (id: string | null) => {
      if (!id) return;
      // Manual selection releases any ?table= deep-link pin.
      explicitTableRef.current = null;
      setFlowId(id);
      setView('completed');
      setKpiBucket(null);
      setPage(0);
      setSelected(null);
      // All-view-specific filters reset on table change (same as view reset).
      setAllTableFilter(null);
      setAllStageFilter([]);
      setAllTypeFilter([]);
      saveSelectedFlowId(accountId, id);
    },
    [accountId]
  );

  const selectKpiBucket = useCallback((bucket: FollowupKpiBucket | null) => {
    setKpiBucket(bucket);
    setPage(0);
    setSelected(null);
  }, []);

  const selectView = useCallback((v: Exclude<FlowTableView, 'all'>) => {
    setView(v);
    setPage(0);
  }, []);

  const applyFilters = useCallback(
    (
      date: AppliedDateFilter | null,
      assignee: WorkspaceAssigneeSelection,
      columns: WorkspaceColumnFilters
    ) => {
      setAppliedDate(date);
      setAppliedAssignee(assignee);
      setAppliedColumns(columns);
      setPage(0);
      setSelected(null);
    },
    []
  );

  // Persist one column's header tint (null resets to the default).
  // Optimistic: paint immediately, revert + toast when the server
  // rejects (same pattern as the Members tab role editor).
  const handleSaveHeaderColor = useCallback(
    async (columnKey: string, color: string | null) => {
      if (!flowId) return;
      const previous = headerColors;
      setHeaderColors((prev) => {
        const next = { ...prev };
        if (color === null) delete next[columnKey];
        else next[columnKey] = color;
        return next;
      });
      try {
        const res = await fetch(`/api/flows/${flowId}/header-colors`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ column_key: columnKey, color }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            (payload as { error?: string }).error ?? 'Could not save the color.'
          );
        }
      } catch (err) {
        setHeaderColors(previous);
        toast.error(
          err instanceof Error ? err.message : 'Could not save the color.'
        );
      }
    },
    [flowId, headerColors]
  );

  // Persist one Meta Lead Ads column's custom header (null restores
  // the original question). Optimistic: paint immediately, revert +
  // toast when the server rejects (same pattern as header colors).
  // Meta-only callers: the menu renders solely on Meta tables, and
  // the API itself rejects non-Meta flows.
  const handleSaveHeaderLabel = useCallback(
    async (columnKey: string, label: string | null) => {
      if (!flowId) return;
      const visKey = metaHeaderLabelKey(columnKey);
      const previous = headerLabels;
      setHeaderLabels((prev) => {
        const next = { ...prev };
        if (label === null) delete next[visKey];
        else next[visKey] = label;
        return next;
      });
      try {
        const res = await fetch(
          `/api/integrations/meta-lead-ads/flows/${flowId}/header-labels`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ column_key: columnKey, label }),
          }
        );
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            (payload as { error?: string }).error ??
              'Could not save the header name.'
          );
        }
      } catch (err) {
        setHeaderLabels(previous);
        toast.error(
          err instanceof Error ? err.message : 'Could not save the header name.'
        );
        throw err;
      }
    },
    [flowId, headerLabels]
  );

  // Header paint helpers live below the visibility memo (they
  // need the visible column set for the uniqueness map).

  const selectPageSize = useCallback((value: string | null) => {
    if (value === null) return;
    // Legacy 25 migrates to the current default; other invalid
    // values are ignored so current state is preserved.
    const size = normalizeWorkspacePageSize(Number(value));
    if (size === null) return;
    const next = applyWorkspacePageSizeChange(size);
    setPageSize(next.pageSize);
    setPage(next.page);
  }, []);

  // Table rows: server-filtered + paginated per (flow, view, search,
  // filters, page). Loading is DERIVED (requested vs loaded key) so
  // the fetch effect never sets state synchronously — responses
  // reconcile by key, and a stale response for an older key is
  // ignored.
  // Meta Lead Ads tables show every lead in one unified table: the
  // Completed/Incomplete tabs are hidden below and the request
  // always uses view=all (the API default). Flow Tables keep their
  // selected view untouched.
  const effectiveView: FlowTableView =
    payload?.meta?.kind === 'meta_lead_ads' ? 'all' : view;
  const appliedDateRange = appliedDate?.range ?? null;
  // KPI bucket → server-side follow-up datetime range using the same
  // viewer-local day boundaries as the KPI counts, so filtering and
  // counts always agree. AND-ed with the existing search, assignee,
  // date and column filters (the user's own nextFollowUp column
  // filter wins any overlap via intersection).
  const kpiDayBounds = useMemo(() => {
    const now = new Date();
    const today = localDayWindow(now);
    const tomorrow = localDayWindowOffset(now, 1);
    const dayAfter = localDayWindowOffset(now, 2);
    return {
      todayStart: today.start,
      tomorrowStart: tomorrow.start,
      dayAfterStart: dayAfter.start,
    };
  }, []);
  const kpiRange = useMemo(
    () => (kpiBucket === null ? null : kpiBucketRange(kpiBucket, kpiDayBounds)),
    [kpiBucket, kpiDayBounds]
  );
  const effectiveColumns = useMemo(() => {
    if (kpiRange === null) return appliedColumns;
    const current = appliedColumns.nextFollowUp;
    // Shared helper — also clamps an empty intersection to a valid
    // half-open range that matches nothing (the API rejects from > to).
    const { from, to } = intersectFollowUpRanges(current, kpiRange);
    return {
      ...appliedColumns,
      nextFollowUp: { mode: 'range' as const, from, to },
    };
  }, [appliedColumns, kpiRange]);
  const requestKey =
    flowId && !isAllMetaLeadsId(flowId)
      ? `${flowId}|${effectiveView}|${debouncedSearch}|${appliedDateRange?.from ?? ''}|${appliedDateRange?.to ?? ''}|${serializeAssigneeSelection(appliedAssignee)}|${columnFiltersRequestKey(effectiveColumns)}|${page}|${pageSize}`
      : null;
  const loading = requestKey !== null && requestKey !== loadedKey;
  useEffect(() => {
    if (!flowId || isAllMetaLeadsId(flowId) || !requestKey) return;
    const ctrl = new AbortController();
    const qs = buildWorkspaceTableQuery({
      view: effectiveView,
      search: debouncedSearch,
      page,
      pageSize,
      dateRange: appliedDateRange,
      assignee: appliedAssignee,
      columns: effectiveColumns,
    });
    fetch(`/api/flows/${flowId}/table?${qs}`, {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        // Same expired-session rule as the flows list above: a 401
        // redirects to sign-in via the shared handler and never
        // surfaces as a raw table error. Other statuses fall through
        // to the existing error handling below.
        if (handleExpiredSessionResponse(res)) return;
        const json = (await res.json().catch(() => null)) as
          (FlowTablePayload & { error?: unknown }) | null;
        if (!res.ok || !json || !('rows' in json)) {
          throw new Error(
            json && typeof json.error === 'string'
              ? json.error
              : `Couldn't load table (${res.status})`
          );
        }
        if (ctrl.signal.aborted) return;
        setPayload(json as FlowTablePayload);
        setTableError(null);
        setLoadedKey(requestKey);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (ctrl.signal.aborted) return;
        setTableError(
          err instanceof Error ? err.message : "Couldn't load table."
        );
        setLoadedKey(requestKey);
      });
    return () => ctrl.abort();
  }, [
    flowId,
    requestKey,
    effectiveView,
    debouncedSearch,
    appliedDateRange,
    appliedAssignee,
    effectiveColumns,
    page,
    pageSize,
    refreshSeq,
  ]);

  // All Meta Leads virtual view: server-side combined read across every
  // Meta table (hidden + disabled included). Same search/date/assignee/
  // column-filter semantics as individual tables, plus table + stage +
  // type filters. Pagination applies to the FILTERED combined set.
  const isAllMetaLeads = isAllMetaLeadsId(flowId);
  const allRequestKey = isAllMetaLeads
    ? `all|${debouncedSearch}|${appliedDateRange?.from ?? ''}|${appliedDateRange?.to ?? ''}|${serializeAssigneeSelection(appliedAssignee)}|${columnFiltersRequestKey(effectiveColumns)}|${allTableFilter ?? ''}|${[...allStageFilter].sort().join(',')}|${[...allTypeFilter].sort().join(',')}|${page}|${pageSize}`
    : null;
  const allLoading = allRequestKey !== null && allRequestKey !== allLoadedKey;
  useEffect(() => {
    if (!isAllMetaLeads || !allRequestKey) return;
    const ctrl = new AbortController();
    const qs = buildAllMetaLeadsQuery({
      search: debouncedSearch,
      page,
      pageSize,
      dateFrom: appliedDateRange?.from ?? null,
      dateTo: appliedDateRange?.to ?? null,
      assignee: serializeAssigneeSelection(appliedAssignee),
      tableId: allTableFilter,
      stage: allStageFilter.length > 0 ? allStageFilter : null,
      leadType: allTypeFilter.length > 0 ? allTypeFilter : null,
      callStatus:
        effectiveColumns.callStatus.length > 0
          ? effectiveColumns.callStatus
          : null,
      followUpStatus:
        effectiveColumns.followUpStatus.length > 0
          ? effectiveColumns.followUpStatus
          : null,
      // KPI bucket → server-side follow-up datetime range (same
      // intersection as individual tables, so counts and filtering
      // always agree).
      nextFollowUpFrom: effectiveColumns.nextFollowUp?.from ?? null,
      nextFollowUpTo: effectiveColumns.nextFollowUp?.to ?? null,
    });
    fetch(`/api/workspace/all-meta-leads?${qs}`, {
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (res) => {
        if (handleExpiredSessionResponse(res)) return;
        const json = (await res.json().catch(() => null)) as
          (AllMetaLeadsPayload & { error?: unknown }) | null;
        if (!res.ok || !json || !('rows' in json)) {
          throw new Error(
            json && typeof json.error === 'string'
              ? json.error
              : `Couldn't load All Meta Leads (${res.status})`
          );
        }
        if (ctrl.signal.aborted) return;
        setAllPayload(json as AllMetaLeadsPayload);
        setAllTableError(null);
        setAllLoadedKey(allRequestKey);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (ctrl.signal.aborted) return;
        setAllTableError(
          err instanceof Error ? err.message : "Couldn't load All Meta Leads."
        );
        setAllLoadedKey(allRequestKey);
      });
    return () => ctrl.abort();
  }, [
    isAllMetaLeads,
    allRequestKey,
    debouncedSearch,
    appliedDateRange,
    appliedAssignee,
    effectiveColumns,
    allTableFilter,
    allStageFilter,
    allTypeFilter,
    page,
    pageSize,
    refreshSeq,
  ]);

  const totalPages = useMemo(() => {
    if (isAllMetaLeads) {
      const total = allPayload?.meta.total ?? 0;
      return Math.max(1, Math.ceil(total / pageSize));
    }
    const total = payload?.meta.total ?? 0;
    return Math.max(1, Math.ceil(total / pageSize));
  }, [payload, allPayload, pageSize, isAllMetaLeads]);
  // Deep link (e.g. from Call Recordings): ?contact=<contacts.id>
  // selects the first row for that lead — the exact same `selected`
  // state a row click sets, so the same drawer opens. Inbox "Open in
  // Workspace" appends &highlight=only to skip the drawer while
  // keeping locate/scroll/highlight identical. Runs once per
  // param value: closing the drawer never reopens it, and an
  // unknown id (or a lead with no flow rows) leaves the plain table.
  // The rows are already account-scoped, so a foreign id can only
  // ever match nothing.
  //
  // When the lead is not on the loaded page, a one-shot targeted
  // lookup resolves its (flow, view, page) and navigates there
  // through the normal table path — the row below then selects it,
  // so the drawer keeps its full payload context. A manual
  // selection always wins: we never yank the user away from a lead
  // they opened themselves.
  const deepLinkParams = useSearchParams();
  const deepLinkContactId = deepLinkParams.get('contact');
  // Highlight-only mode (?contact=<id>&highlight=only, used by
  // Inbox "Open in Workspace"): locate, scroll, and wash the row
  // exactly like a normal deep link, but never select it — the
  // details drawer stays closed. Absent for every other caller,
  // which keeps the existing select-and-open behavior.
  const highlightOnly = deepLinkParams.get('highlight') === 'only';
  const appliedContactRef = useRef<string | null | undefined>(undefined);
  const locatedContactRef = useRef<string | null | undefined>(undefined);
  // Recording / Recent Calls lead links append `?sidebar=collapsed`
  // alongside `?contact=` (see workspaceContactHref). That flag is a
  // purely tab-scoped, URL-driven hint consumed by the shell's
  // useSidebarCollapsed first-paint snapshot — this page performs no
  // sidebar writes and no navigation for it, so the contact locate →
  // select → highlight sequence below runs exactly like the Inbox
  // flow. Expanding the rail forgets the flag via the shell toggle
  // without storing anything.
  // Temporary deep-link highlight (contact id whose row gets a
  // ~4s blue wash once located) and the miss notice. Both are
  // purely visual: no record writes, no badge, no label.
  const [highlightContactId, setHighlightContactId] = useState<string | null>(
    null
  );
  const [deepLinkNotice, setDeepLinkNotice] = useState<string | null>(null);
  useEffect(() => {
    // Fail-closed ordering: never mark the param as applied before
    // the payload exists. On fresh navigation (e.g. from Call
    // Recordings) payload is null on the first run — stamping the
    // ref there suppressed the retry once the rows arrived, so the
    // lead was never selected.
    if (!deepLinkContactId || !payload) return;
    if (appliedContactRef.current === deepLinkContactId) return;
    const row = findWorkspaceRowForContact(payload.rows, deepLinkContactId);
    if (row) {
      if (!highlightOnly) setSelected(row);
      setHighlightContactId(deepLinkContactId);
      appliedContactRef.current = deepLinkContactId;
      return;
    }
    if (selected || locatedContactRef.current === deepLinkContactId) return;
    locatedContactRef.current = deepLinkContactId;
    const ctrl = new AbortController();
    fetch(
      `/api/workspace/locate-contact?contact_id=${encodeURIComponent(deepLinkContactId)}&page_size=${pageSize}`,
      { signal: ctrl.signal, cache: 'no-store' }
    )
      .then(async (res) => {
        const body = (await res
          .json()
          .catch(() => null)) as LocateContactResponse | null;
        if (!body || body.found !== true) {
          // Resolvable nowhere the caller may see: surface a
          // notice instead of leaving a silently plain table.
          // Never navigates to an unrelated lead.
          setDeepLinkNotice(
            'Could not locate that lead in your workspace tables. It may have been moved, deleted, or shared outside your access.'
          );
          return;
        }
        if (typeof body.flow_id !== 'string' || !body.flow_id) return;
        if (body.view !== 'completed' && body.view !== 'incomplete') return;
        if (!Number.isInteger(body.page) || body.page < 0) return;
        // Route through normal flow/view/page state so the table
        // refetches and the match above fires on the fresh payload.
        setFlowId(body.flow_id);
        setView(body.view);
        setPage(body.page);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [deepLinkContactId, highlightOnly, payload, pageSize, selected]);

  // Temporary deep-link highlight: once the located lead's row is
  // rendered, scroll it into view and wash it light blue for ~4s.
  // The row carries only a data-contact-id hook and highlight
  // classes — no badge, no label, no record change. Re-runs when
  // the payload arrives (post-locate navigation) so timing never
  // strands the highlight; cleanup clears the timer on unmount.
  useEffect(() => {
    if (!highlightContactId) return;
    const el = document.querySelector(
      `tr[data-contact-id="${highlightContactId}"]`
    );
    el?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    });
    const t = window.setTimeout(() => setHighlightContactId(null), 4000);
    return () => window.clearTimeout(t);
  }, [highlightContactId, payload]);

  const activeFlowName = isAllMetaLeadsId(flowId)
    ? ALL_META_LEADS_LABEL
    : (flows?.find((f) => f.id === flowId)?.name ?? null);

  const customFields = useMemo(() => payload?.customFields ?? [], [payload]);
  // Meta Lead Ads only: drop the "Lead Received" business column
  // (displayed as "Lead Source") from the visible table AND the
  // Columns menu — Meta leads carry the real Source answer column
  // instead, so the derived duplicate is redundant. Stored values,
  // field definitions, filter metadata, and Flow Tables are
  // untouched; the field stays manageable from any Flow Table.
  // The All Meta Leads combined view is Meta-only too.
  const isMetaTable = payload?.meta?.kind === 'meta_lead_ads' || isAllMetaLeads;
  const customFieldsScoped = useMemo(
    () =>
      customFields.filter(
        (f) =>
          (isMetaTable ? !isLeadReceivedField({ name: f.name }) : true) &&
          // UI-only visibility toggle (Settings → Meta → CRM
          // Integration): hiding drops the header, every cell, and
          // the Columns-menu entry with no empty space — values,
          // statuses, events, and tokens are untouched.
          (showLeadQualityColumn ? true : !isLeadQualityField(f))
      ),
    [isMetaTable, customFields, showLeadQualityColumn]
  );
  // Live business-column metadata for the Filters panel: each
  // column's own options (never hardcoded) + presence flags for
  // the date sections. Resolved by case-insensitive stored name —
  // the same rule the table RPC filters by.
  const columnFilterOptions = useMemo(() => {
    const byName = new Map(
      customFields.map((f) => [f.name.trim().toLowerCase(), f] as const)
    );
    const selectOptions = (name: string): string[] => {
      const field = byName.get(name);
      return field && Array.isArray(field.options) ? [...field.options] : [];
    };
    return {
      callStatus: selectOptions('call status'),
      followUpStatus: selectOptions('follow-up status'),
      lastContactDate: byName.has('last contact date'),
      nextFollowUp: byName.has('next follow-up date & time'),
    };
  }, [customFields]);
  const overridesForRequest =
    valueOverrides.key === requestKey ? valueOverrides.map : {};

  const reloadTable = useCallback(() => {
    setRefreshSeq((n) => n + 1);
  }, []);

  // Live sync: subscribe to flow_runs Realtime for the selected flow
  // so new runs, edits, and deletions surface WITHOUT a manual refresh.
  // The subscription only SCHEDULES the existing debounced reloadTable()
  // (never splices rows client-side) — the `/api/flows/[id]/table` RPC
  // remains the single source of truth for rows, filters, pagination,
  // and authorization. flow_runs RLS already isolates accounts, and the
  // channel is scoped to this account + flow. Cleanup (flow change /
  // unmount) removes the channel and cancels any pending debounce.
  useWorkspaceRealtime({
    accountId,
    flowId,
    onChange: reloadTable,
  });

  // Two-way Travel CRM sync: after a successful lead create whose
  // dialog edits landed in Workspace, refresh the table and patch
  // the open row instantly — custom-field cells (Type/Stage/Received)
  // through the same optimistic override map as manual edits, flow
  // answers + contact name/phone on the drawer row. The table refetch
  // then confirms every patched value from the server.
  const handleTravelCrmSynced = useCallback(
    (
      patch: {
        answers: Record<string, string | null>;
        name: string | null;
        phone: string | null;
        customValues: Record<string, string | null>;
      },
      runId: string
    ) => {
      if (requestKey && Object.keys(patch.customValues).length > 0) {
        setValueOverrides((prev) => ({
          key: requestKey,
          map: {
            ...(prev.key === requestKey ? prev.map : {}),
            [runId]: {
              ...((prev.key === requestKey ? prev.map : {})[runId] ?? {}),
              ...patch.customValues,
            },
          },
        }));
      }
      setSelected((prev) =>
        prev === null
          ? prev
          : {
              ...prev,
              ...(patch.name !== null ? { name: patch.name } : {}),
              ...(patch.phone !== null ? { phone: patch.phone } : {}),
              ...('answers' in prev
                ? {
                    answers: {
                      ...(prev as FlowTableRow).answers,
                      ...patch.answers,
                    },
                  }
                : {}),
            }
      );
      reloadTable();
    },
    [reloadTable, requestKey]
  );

  // Meta Lead Ads only: the canonical "Next Follow-up Date & Time"
  // column. Saving it offers a linked Reminders reminder (the
  // dialog); clearing it cancels the linked scheduled reminder.
  // Flow Tables have no reminder hook — their saves behave exactly
  // as before.
  const followupFieldId = useMemo(
    () =>
      customFields.find(
        (f) =>
          f.field_type === 'datetime' && isWorkspaceFollowupFieldName(f.name)
      )?.id ?? null,
    [customFields]
  );
  // Single Schedule Follow-up modal state. Clicking the Meta
  // follow-up cell opens it directly with the row's lead details
  // and current value; saving inside the modal writes the cell and
  // creates/updates the linked reminder with one identical
  // timestamp. Flow Tables never set this state.
  const [scheduleModal, setScheduleModal] = useState<{
    runId: string;
    fieldId: string;
    name: string | null;
    phone: string | null;
    initialValue: string | null;
    originFlowId?: string | null;
  } | null>(null);

  // Follow-up cell entry point (simple workflow): open the
  // schedule dialog directly with the row's identity, column, and
  // current value. No attempt lookup, no result gating — the
  // salesperson can always schedule, edit, or clear.
  // All-view rows pass their originating flowId (never the virtual id).
  const openFollowupForRow = useCallback(
    (
      row: {
        runId: string;
        name: string | null;
        phone: string | null;
      },
      fieldId: string,
      initialValue: string | null,
      originFlowId?: string | null
    ) => {
      const effectiveFlowId = originFlowId ?? flowId;
      if (!effectiveFlowId) return;
      setScheduleModal({
        runId: row.runId,
        fieldId,
        name: row.name,
        phone: row.phone,
        initialValue,
        originFlowId: originFlowId ?? null,
      });
    },
    [flowId]
  );

  // Meta Lead Ads Tables only: manual assignment through the
  // audited endpoint (write + history in one step). The save runs
  // for the Assigned To column via CustomCell's saveAssignee
  // override; Flow Tables never pass that override.
  // All-view rows pass their originating flowId.
  const manualAssignMetaLead = useCallback(
    async (
      runId: string,
      raw: unknown,
      originFlowId?: string | null
    ): Promise<string | null> => {
      const effectiveFlowId = originFlowId ?? flowId;
      if (!effectiveFlowId) throw new Error('Could not save the value.');
      const res = await fetch(
        `/api/flows/${effectiveFlowId}/leads/${runId}/assign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: raw ?? null }),
        }
      );
      const json = (await res.json().catch(() => null)) as {
        assignment?: { current: string | null };
        error?: string;
      } | null;
      if (!res.ok) throw new Error(json?.error ?? 'Could not save the value.');
      toast.success('Owner updated.');
      return json?.assignment?.current ?? null;
    },
    [flowId]
  );

  const handleCustomSaved = useCallback(
    (fieldId: string, runId: string, value: string | null) => {
      if (!requestKey) return;
      setValueOverrides((prev) => ({
        key: requestKey,
        map: {
          ...(prev.key === requestKey ? prev.map : {}),
          [runId]: {
            ...((prev.key === requestKey ? prev.map : {})[runId] ?? {}),
            [fieldId]: value,
          },
        },
      }));
      // An assignee edit can move the row in or out of the active
      // assignee filter — re-sync with the server so the filtered
      // set stays truthful. (Submission Time never changes, so date
      // filtering needs no such resync.)
      if (appliedAssignee.type !== 'all') {
        const field = customFields.find((f) => f.id === fieldId);
        if (field && isAssigneeField(field)) reloadTable();
      }
      // A quality-status save stores the value; when it carries a
      // verified preview token the mapped Meta event is submitted
      // with the exact previewed bytes (deduped). Open the lead
      // drawer so the delivery status is immediately visible for
      // the new status.
      const qualityField = customFields.find((f) => f.id === fieldId);
      if (qualityField && isLeadQualityField(qualityField)) {
        const row =
          (payload?.rows ?? []).find((r) => r.runId === runId) ?? null;
        if (row) setSelected(row);
        setCrmPreviewBump((n) => n + 1);
      }
    },
    [requestKey, appliedAssignee, customFields, reloadTable, payload]
  );

  // All Meta Leads: custom-cell save with the ORIGINATING flow id.
  // Same optimistic override pattern as individual tables, but keyed by
  // the All-view request so a stale edit never leaks into a newer fetch.
  // Assignment edits re-sync (assignee filter); all actions operate on
  // the original flow/run (never the virtual id).
  const handleAllCustomSaved = useCallback(
    (
      originFlowId: string,
      fieldId: string,
      runId: string,
      value: string | null
    ) => {
      if (!allRequestKey) return;
      void originFlowId;
      setValueOverrides((prev) => ({
        key: allRequestKey,
        map: {
          ...(prev.key === allRequestKey ? prev.map : {}),
          [runId]: {
            ...((prev.key === allRequestKey ? prev.map : {})[runId] ?? {}),
            [fieldId]: value,
          },
        },
      }));
      if (appliedAssignee.type !== 'all') reloadTable();
    },
    [allRequestKey, appliedAssignee, reloadTable]
  );

  // All Meta Leads: pin/hide via the ORIGINATING flow's prefs (per-user
  // per-flow, same API as individual tables). Best-effort optimistic.
  const handleAllTogglePin = useCallback(
    async (originFlowId: string, runId: string) => {
      const key = `${originFlowId}:${runId}`;
      if (rowActionPending.has(key)) return;
      const pinned = pinnedIds.has(runId);
      setPinnedIds((prev) => {
        const next = new Set(prev);
        if (pinned) next.delete(runId);
        else next.add(runId);
        return next;
      });
      setRowActionPending((prev) => new Set(prev).add(key));
      try {
        const res = await fetch(`/api/flows/${originFlowId}/row-prefs`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flow_run_id: runId, pinned: !pinned }),
        });
        if (!res.ok) throw new Error('Could not save pin.');
        toast.success(pinned ? 'Row unpinned' : 'Row pinned to the top');
      } catch (err) {
        setPinnedIds((prev) => {
          const next = new Set(prev);
          if (pinned) next.add(runId);
          else next.delete(runId);
          return next;
        });
        toast.error(err instanceof Error ? err.message : 'Could not save pin.');
      } finally {
        setRowActionPending((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [rowActionPending, pinnedIds]
  );

  const handleAllHideRow = useCallback(
    async (originFlowId: string, runId: string) => {
      const key = `${originFlowId}:${runId}`;
      if (rowActionPending.has(key)) return;
      const row = allPayload?.rows.find((r) => r.runId === runId) ?? null;
      setHiddenRows((prev) =>
        prev.some((h) => h.flow_run_id === runId)
          ? prev
          : [
              ...prev,
              {
                flow_run_id: runId,
                name: row?.name ?? null,
                phone: row?.phone ?? null,
              },
            ]
      );
      setRowActionPending((prev) => new Set(prev).add(key));
      try {
        const res = await fetch(`/api/flows/${originFlowId}/row-prefs`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flow_run_id: runId, hidden: true }),
        });
        if (!res.ok) throw new Error('Could not hide row.');
        toast.success('Row hidden');
      } catch (err) {
        setHiddenRows((prev) => prev.filter((h) => h.flow_run_id !== runId));
        toast.error(err instanceof Error ? err.message : 'Could not hide row.');
      } finally {
        setRowActionPending((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [rowActionPending, allPayload]
  );

  // All-view stage/type options (canonical business defaults —
  // the same option sets individual tables provision per flow).
  const allStageOptions = useMemo(() => [...STAGE_OPTIONS], []);
  const allTypeOptions = useMemo(() => [...LEAD_TYPE_OPTIONS], []);

  // All-view column-filter metadata: canonical business-column
  // options (same sets individual tables provision), so the Call
  // Status / Follow-Up Status sections render even though no single
  // flow's field list backs the combined view.
  const allColumnFilterOptions = useMemo(
    () => ({
      callStatus: [...CALL_STATUS_OPTIONS],
      followUpStatus: [...FOLLOW_UP_STATUS_OPTIONS],
      lastContactDate: false,
      nextFollowUp: true,
    }),
    []
  );

  // All-view visible rows: hidden rows removed, pinned rows first
  // (both stable — relative order within each group is the
  // server's). The server RPC has no per-user prefs, so the client
  // applies them here exactly like the individual fallback path.
  const allHiddenIdSet = useMemo(
    () => new Set(hiddenRows.map((h) => h.flow_run_id)),
    [hiddenRows]
  );
  const allVisibleRows = useMemo(
    () =>
      orderPinnedFirst(
        excludeHiddenRows(allPayload?.rows ?? [], allHiddenIdSet),
        pinnedIds
      ),
    [allPayload, allHiddenIdSet, pinnedIds]
  );
  const allHiddenRows = useMemo(
    () =>
      hiddenRows.filter((h) =>
        (allPayload?.rows ?? []).some((r) => r.runId === h.flow_run_id)
      ),
    [hiddenRows, allPayload]
  );

  // All Meta Leads: restore one hidden row via its ORIGINATING
  // flow's prefs (per-user per-flow, same API as individual tables).
  const handleAllRestoreRow = useCallback(
    async (runId: string) => {
      const row = allPayload?.rows.find((r) => r.runId === runId) ?? null;
      const originFlowId = row?.flowId ?? null;
      const key = originFlowId ? `${originFlowId}:${runId}` : runId;
      if (!originFlowId || rowActionPending.has(key)) return;
      const prevHidden = hiddenRows;
      setHiddenRows((prev) => prev.filter((h) => h.flow_run_id !== runId));
      setRowActionPending((prev) => new Set(prev).add(key));
      try {
        const res = await fetch(`/api/flows/${originFlowId}/row-prefs`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flow_run_id: runId, hidden: false }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(
            (body as { error?: string }).error ?? 'Could not restore the row.'
          );
        }
        toast.success('Row restored');
        reloadTable();
      } catch (err) {
        setHiddenRows(prevHidden);
        toast.error(
          err instanceof Error ? err.message : 'Could not restore the row.'
        );
      } finally {
        setRowActionPending((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [allPayload, hiddenRows, rowActionPending, reloadTable]
  );

  // All Meta Leads: restore every hidden row in this view, grouped
  // by originating flow (one precise per-row unhide each — never a
  // per-flow wipe, so other hidden rows outside this view survive).
  const handleAllRestoreAllHidden = useCallback(async () => {
    if (rowActionPending.has('__all__') || allHiddenRows.length === 0) return;
    const prevHidden = hiddenRows;
    const ids = new Set(allHiddenRows.map((h) => h.flow_run_id));
    setHiddenRows((prev) => prev.filter((h) => !ids.has(h.flow_run_id)));
    setRowActionPending((prev) => new Set(prev).add('__all__'));
    try {
      const results = await Promise.allSettled(
        allHiddenRows.map((h) => {
          const row =
            allPayload?.rows.find((r) => r.runId === h.flow_run_id) ?? null;
          const originFlowId = row?.flowId ?? null;
          if (!originFlowId) throw new Error('Could not restore hidden rows.');
          return fetch(`/api/flows/${originFlowId}/row-prefs`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ flow_run_id: h.flow_run_id, hidden: false }),
          }).then(async (res) => {
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              throw new Error(
                (body as { error?: string }).error ??
                  'Could not restore hidden rows.'
              );
            }
          });
        })
      );
      const failed = results.some((r) => r.status === 'rejected');
      if (failed) throw new Error('Could not restore hidden rows.');
      toast.success(
        allHiddenRows.length > 0
          ? `Restored ${allHiddenRows.length} hidden row${allHiddenRows.length === 1 ? '' : 's'}`
          : 'Hidden rows restored'
      );
      reloadTable();
    } catch (err) {
      setHiddenRows(prevHidden);
      toast.error(
        err instanceof Error ? err.message : 'Could not restore hidden rows.'
      );
    } finally {
      setRowActionPending((prev) => {
        const next = new Set(prev);
        next.delete('__all__');
        return next;
      });
    }
  }, [allHiddenRows, allPayload, hiddenRows, rowActionPending, reloadTable]);

  // All-view column visibility (virtual scope, localStorage-backed).
  const allVisibility = useWorkspaceVisibility(
    accountId,
    isAllMetaLeads ? ALL_META_LEADS_ID : null,
    []
  );
  // UI-only: the Status column is hidden — the Completed/Incomplete
  // tabs already communicate classification. The column stays in the
  // payload (drawer badges, types, API untouched).
  //
  // Column visibility is presentation-only state (account + flow
  // scoped, localStorage-backed): hiding filters these render
  // arrays, never the payload — data, definitions, values, and
  // order are preserved, so a restored column returns to its
  // original position.
  // Meta Lead Ads only: hide redundant dynamic identity columns
  // (e.g. a "Full name" question column duplicating the system Name
  // column) by default. The columns stay in the payload and in the
  // Columns menu, so they can be restored at any time; unhiding
  // persists because stored preferences always win over these
  // defaults. Flow Tables pass nothing and behave exactly as before.
  const metaDefaultHiddenIds = useMemo(
    () =>
      metaDefaultHiddenColumnIds(
        payload?.columns ?? [],
        payload?.meta?.kind === 'meta_lead_ads'
      ),
    [payload?.meta?.kind, payload?.columns]
  );
  const visibility = useWorkspaceVisibility(
    accountId,
    flowId,
    metaDefaultHiddenIds
  );
  // Visible customs feed non-grid consumers (lead-received
  // detection); the GRID iterates orderedColumns (the shared order
  // model), never these arrays directly.
  const { customFields: customFieldsVisible } = useMemo(
    () =>
      applyVisibility(
        payload?.columns ?? [],
        customFieldsScoped,
        visibility.hiddenIds
      ),
    [payload, customFieldsScoped, visibility.hiddenIds]
  );

  // "Lead Received" auto-detection: when the cell has no stored
  // value, display the ad-platform default (Facebook/Instagram)
  // derived read-only from the row's contact source URL — the
  // same derivation the old Lead Source icon used. A manual pick
  // is stored and always wins; detection is never written back.
  const leadReceivedField = useMemo(
    () =>
      customFieldsVisible.find((f) => isLeadReceivedField({ name: f.name })) ??
      null,
    [customFieldsVisible]
  );
  // Doubled-width defaults for "Customer Response" / "Next Action"
  // (2 × 224px natural cap = 448px, inside the 80–500 band).
  // Stored user widths spread LAST and always win, so no saved
  // preference is ever reset — columns the user never resized
  // simply render at the doubled default, while explicitly
  // resized columns (these or any others) keep their exact saved
  // pixels. Keyed by stable `custom:<uuid>` identity, so renames
  // never orphan the default; hidden fields stay included so
  // unhiding restores the wide default.
  const effectiveColumnWidths = useMemo(
    () => ({
      ...defaultColumnWidthsForFields(customFields),
      ...columnWidths,
    }),
    [customFields, columnWidths]
  );
  const receivedDefaults = useMemo(() => {
    if (!leadReceivedField || !payload) return {} as Record<string, string>;
    const map: Record<string, string> = {};
    for (const row of payload.rows) {
      const label = receivedDefaultLabel(
        adSourcePlatform(row.sourceUrl ?? null)
      );
      if (label) map[row.runId] = label;
    }
    return map;
  }, [leadReceivedField, payload]);

  // Visible table rows for the current pin/hide prefs: hidden rows
  // removed, pinned rows first (both stable — relative order within
  // each group is the server's). Post-migration-117 the server
  // applies the same rules, so these are no-ops on migrated data
  // and the fallback otherwise; either way the client and server
  // can never disagree on membership or pin-partitioning.
  const hiddenIdSet = useMemo(
    () => new Set(hiddenRows.map((h) => h.flow_run_id)),
    [hiddenRows]
  );
  const visibleRows = useMemo(
    () =>
      orderPinnedFirst(
        excludeHiddenRows(payload?.rows ?? [], hiddenIdSet),
        pinnedIds
      ),
    [payload, hiddenIdSet, pinnedIds]
  );

  // ---------- Mobile-only Workspace (list + bottom sheet) ----------
  // Normalizes both table modes into one compact shape. Desktop
  // rendering below is untouched; these memos only feed the mobile
  // list/sheet rendered under `isMobile`. The bottom-sheet bundle
  // itself lives in workspace-mobile-detail so the page keeps a
  // single inline header-override resolver (in the desktop drawer).
  const stageFieldForFlow = useMemo(
    () => customFieldsScoped.find((f) => isStageField(f)) ?? null,
    [customFieldsScoped]
  );

  const storedCustomFor = useCallback(
    (runId: string, field: WorkspaceField): string | null => {
      // `null` fallback keeps this callback referentially stable
      // instead of allocating a fresh empty object per render.
      const map =
        valueOverrides.key === requestKey ? valueOverrides.map : null;
      return (
        map?.[runId]?.[field.id] ??
        payload?.customValues?.[runId]?.[field.id] ??
        (leadReceivedField?.id === field.id
          ? (receivedDefaults[runId] ?? null)
          : null)
      );
    },
    [valueOverrides, requestKey, payload, leadReceivedField, receivedDefaults]
  );

  const flowMobileItems = useMemo<MobileLeadListItem[]>(
    () =>
      visibleRows.map((row) => {
        let stage: string | null = null;
        if (stageFieldForFlow) {
          stage =
            displayWorkspaceValue(
              stageFieldForFlow,
              storedCustomFor(row.runId, stageFieldForFlow)
            ) ?? defaultBusinessValue(stageFieldForFlow);
        }
        return {
          runId: row.runId,
          contactId: row.contactId,
          name: row.name,
          phone: row.phone,
          startedAt: row.startedAt,
          stage,
          // Same resolver as the desktop cell/option: the badge
          // tracks the just-saved value immediately (override-aware
          // via storedCustomFor above).
          stageChip:
            stageFieldForFlow && stage
              ? getSelectChip(stageFieldForFlow.name, stage)
              : null,
        };
      }),
    [visibleRows, stageFieldForFlow, storedCustomFor]
  );

  const allMobileItems = useMemo<MobileLeadListItem[]>(
    () => {
      // Same override-aware resolution as the desktop All-view cell
      // and the mobile detail bundle: badge + label track the
      // just-saved value immediately, per the row's own table.
      const fieldsByFlow = allPayload?.fieldsByFlow ?? {};
      const overrides =
        valueOverrides.key === allRequestKey ? valueOverrides.map : {};
      const storedAll = (runId: string, fieldId: string | null, fallback: string | null) => {
        if (!fieldId) return fallback;
        const ov = overrides[runId] ?? {};
        if (fieldId in ov) return ov[fieldId] ?? null;
        const custom = allPayload?.customValues?.[runId] ?? {};
        if (fieldId in custom) return custom[fieldId] ?? fallback;
        return fallback;
      };
      return allVisibleRows.map((row) => {
        const stageField = allRowField(row, 'stage', fieldsByFlow);
        const stored = storedAll(
          row.runId,
          row.fieldIds.stage,
          businessFallback(row, 'stage')
        );
        const stage = stageField
          ? (displayWorkspaceValue(stageField, stored) ??
            defaultBusinessValue(stageField))
          : stored;
        return {
          runId: row.runId,
          contactId: row.contactId,
          name: row.name,
          phone: row.phone,
          startedAt: row.startedAt,
          stage,
          stageChip:
            stageField && stage
              ? getSelectChip(stageField.name, stage)
              : null,
        };
      });
    },
    [allVisibleRows, allPayload, valueOverrides, allRequestKey]
  );

  // All Meta Leads: row click mapping shared by the desktop table and
  // the mobile list so both open the identical record.
  const selectAllRow = useCallback(
    (row: AllMetaViewRow) => {
      setSelected({
        ...row,
        originFlowId: row.flowId,
        originTableName: row.tableName,
        metaDetails:
          (allPayload?.rows.find((r) => r.runId === row.runId)
            ?.metaDetails ?? null) as FlowTableRow['metaDetails'],
        answers: {},
        status: 'completed' as const,
        runStatus: 'completed',
        lastAdvancedAt: row.startedAt ?? null,
        completedAt: null,
      } as unknown as SelectedLead);
    },
    [allPayload]
  );

  // Mobile lead-to-lead navigation (arrows + swipe): follows the
  // visible list order (current sort/filter/page), both table modes.
  // Same-page turns select immediately; boundary turns fetch the next
  // page through the existing pagination mechanism and select its
  // edge row once the data arrives. Never wraps around.
  const [navLoading, setNavLoading] = useState(false);
  const pendingNavRef = useRef<null | { dir: 'prev' | 'next'; page: number }>(
    null
  );

  const adjacentChoice = useCallback(
    (dir: 'prev' | 'next') => {
      if (!selected)
        return { runId: null as string | null, page: null as number | null };
      const maybeOrigin = selected as unknown as { originFlowId?: unknown };
      const isAll = typeof maybeOrigin.originFlowId === 'string';
      const rows = isAll ? allVisibleRows : visibleRows;
      const total = isAll
        ? (allPayload?.meta.total ?? 0)
        : (payload?.meta.total ?? 0);
      return adjacentNavChoice({
        rows,
        selectedRunId: selected.runId,
        page,
        pageSize,
        total,
        dir,
      });
    },
    [
      selected,
      allVisibleRows,
      visibleRows,
      allPayload,
      payload,
      page,
      pageSize,
    ]
  );

  const canGoPrevLead = (() => {
    const c = adjacentChoice('prev');
    return c.runId !== null || c.page !== null;
  })();
  const canGoNextLead = (() => {
    const c = adjacentChoice('next');
    return c.runId !== null || c.page !== null;
  })();

  const goToAdjacentLead = useCallback(
    (dir: 'prev' | 'next') => {
      if (navLoading || !selected) return;
      const maybeOrigin = selected as unknown as { originFlowId?: unknown };
      const isAll = typeof maybeOrigin.originFlowId === 'string';
      const choice = adjacentChoice(dir);
      if (choice.runId !== null) {
        if (isAll) {
          const row = allVisibleRows.find((r) => r.runId === choice.runId);
          if (!row) return;
          selectAllRow(row as unknown as AllMetaViewRow);
        } else {
          const row = visibleRows.find((r) => r.runId === choice.runId);
          if (!row) return;
          setSelected(row);
        }
        return;
      }
      if (choice.page === null) return;
      pendingNavRef.current = { dir, page: choice.page };
      setNavLoading(true);
      setPage(choice.page);
    },
    [
      navLoading,
      adjacentChoice,
      selected,
      allVisibleRows,
      visibleRows,
      selectAllRow,
    ]
  );

  // Complete a cross-page turn once the requested page loads (same
  // selection path as tapping a row, so every downstream consumer —
  // serial, actions, recordings — stays in sync). Stale responses
  // can't overwrite anything: selection only ever comes from the
  // current rows, and errors/empty pages just end the turn.
  useEffect(() => {
    const pending = pendingNavRef.current;
    if (!pending) return;
    if (!selected) {
      pendingNavRef.current = null;
      setNavLoading(false);
      return;
    }
    const maybeOrigin = selected as unknown as { originFlowId?: unknown };
    const isAll = typeof maybeOrigin.originFlowId === 'string';
    if (page !== pending.page) return;
    if (isAll ? allLoading : loading) return;
    if (isAll ? allTableError : tableError) {
      pendingNavRef.current = null;
      setNavLoading(false);
      return;
    }
    if (isAll) {
      if (allVisibleRows.length === 0) {
        pendingNavRef.current = null;
        setNavLoading(false);
        return;
      }
      const edgeRow =
        pending.dir === 'next'
          ? allVisibleRows[0]
          : allVisibleRows[allVisibleRows.length - 1];
      selectAllRow(edgeRow as unknown as AllMetaViewRow);
    } else {
      if (visibleRows.length === 0) {
        pendingNavRef.current = null;
        setNavLoading(false);
        return;
      }
      const edgeRow =
        pending.dir === 'next' ? visibleRows[0] : visibleRows[visibleRows.length - 1];
      setSelected(edgeRow);
    }
    pendingNavRef.current = null;
    setNavLoading(false);
  }, [
    page,
    payload,
    allPayload,
    loading,
    allLoading,
    tableError,
    allTableError,
    visibleRows,
    allVisibleRows,
    selected,
    selectAllRow,
  ]);

  // Bottom-sheet bundle for the selected lead (both table modes).
  // Built by the shared mobile-detail module so the page keeps a
  // single inline header-override resolver (in the desktop drawer).
  const mobileDetail: MobileLeadDetail | null = useMemo(() => {
    // 1-based serial matching the visible mobile list (same order
    // the user sees: sort/filter/pagination aware). Null when the
    // selected lead isn't in the current list.
    let serialNumber: number | null = null;
    if (selected) {
      const maybeOrigin = selected as unknown as { originFlowId?: unknown };
      if (typeof maybeOrigin.originFlowId === 'string') {
        const idx = allVisibleRows.findIndex(
          (r) => r.runId === selected.runId
        );
        if (idx >= 0) serialNumber = page * pageSize + idx + 1;
      } else {
        const idx = visibleRows.findIndex((r) => r.runId === selected.runId);
        if (idx >= 0) serialNumber = page * pageSize + idx + 1;
      }
    }
    return buildMobileLeadDetail({
      selected,
      serialNumber,
      flowId,
        activeFlowName,
        payload,
        allPayload,
        customFieldsScoped,
        headerLabels,
        valueOverrides,
        allRequestKey,
        stageFieldForFlow,
        storedCustomFor,
        handleCustomSaved,
        handleAllCustomSaved,
        manualAssignMetaLead,
        openFollowupForRow,
        handleTravelCrmSynced,
        crmPreviewBump,
        isMetaTable,
        followupFieldId,
        leadReceivedField,
        teamMembers,
        crmAllowedFlowIds,
        canSendMessages,
        isAgent,
        canManageAssignments,
      });
    },
    [
      selected,
      flowId,
      activeFlowName,
      payload,
      allPayload,
      customFieldsScoped,
      headerLabels,
      valueOverrides,
      allRequestKey,
      stageFieldForFlow,
      storedCustomFor,
      handleCustomSaved,
      handleAllCustomSaved,
      manualAssignMetaLead,
      openFollowupForRow,
      handleTravelCrmSynced,
      crmPreviewBump,
      isMetaTable,
      followupFieldId,
      leadReceivedField,
      teamMembers,
      crmAllowedFlowIds,
      canSendMessages,
      isAgent,
      canManageAssignments,
      allVisibleRows,
      visibleRows,
      page,
      pageSize,
    ]
  );
  // as one unified grid. Only the header row sticks vertically
  // (top-0) so column titles stay visible while rows scroll.
  // The row-number column hides exactly like any other column.
  const rowVisible = !visibility.hiddenIds.includes(ROW_VIS_ID);

  // Exact rendered header order (one entry PER RENDERED header,
  // hidden columns excluded, business display order applied):
  // row when visible, then flow columns in render order, then
  // business columns in pinned display order. Flow headers are
  // keyed by RENDER key (`sys:<key>` / `flow:<key>`) — never the
  // bare `flow:<key>` visibility id — so a system column and a
  // flow answer sharing one logical key (e.g. var_key "name"
  // beside system Name) keep separate color slots. Widths stay
  // keyed by the stable legacy visibility id (saved widths are
  // preserved); `fallbackIds` lets overrides persisted under the
  // legacy id still apply after the key namespacing.
  //
  // CANONICAL COLUMN ORDER (single source of truth for header AND
  // body rendering). Previously the header row and body rows
  // iterated three parallel arrays with separately maintained
  // positional paint math — any reorder could silently misalign
  // paint from values. Now one ordered id list drives both loops;
  // every entry resolves by stable id (never array index, label,
  // or screen position).
  // FULL (visibility-independent) order inputs: hiding a column
  // must never move its default slot, so unhiding restores it.
  const allFlowColumns = useMemo(
    () =>
      (payload?.columns ?? []).filter(
        (c) => !DISPLAY_EXCLUDED_COLUMN_KEYS.has(c.key)
      ),
    [payload]
  );
  const allBusinessOrdered = useMemo(
    () => orderBusinessColumns(customFieldsScoped),
    [customFieldsScoped]
  );
  const fullDefaultIds = useMemo(
    () =>
      buildDefaultOrderIds({
        includeActions: canSendMessages,
        includeRow: rowVisible,
        flowColumns: allFlowColumns,
        customIds: allBusinessOrdered.map((f) => customFieldVisId(f.id)),
      }),
    [canSendMessages, rowVisible, allFlowColumns, allBusinessOrdered]
  );
  // Pinned first, always: row actions, No., then Name (when the
  // flow carries a system Name column). Identity-based — a
  // flow-collected "Name" question is never pinned.
  const nameOrderId = useMemo(() => {
    const nameCol = allFlowColumns.find((c) => c.system && c.key === 'name');
    return nameCol ? flowOrderId(nameCol) : null;
  }, [allFlowColumns]);
  const pinnedOrderIds = useMemo(
    () => [
      ...(canSendMessages ? [ACTIONS_ORDER_ID] : []),
      ...(rowVisible ? [ROW_VIS_ID] : []),
      ...(nameOrderId ? [nameOrderId] : []),
    ],
    [canSendMessages, rowVisible, nameOrderId]
  );
  const { savedOrder, saveOrder, resetOrder } = useWorkspaceColumnOrder(
    accountId,
    flowId
  );
  // Drag-and-drop column reordering (writers only). The merged id
  // list below is the single source of truth: a drop computes the
  // next complete order via arrayMove, re-renders optimistically
  // through the same memo, and persists ONLY on drop (never during
  // pointer movement). A failed save rolls back via the hook and
  // toasts; reset clears the preference back to default order.
  const [activeColumnId, setActiveColumnId] = useState<string | null>(null);
  const [overColumnId, setOverColumnId] = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const [resettingOrder, setResettingOrder] = useState(false);
  const columnSensors = useSensors(
    // Distance guard: resize handles, rename menus, dropdowns, and
    // inputs never start a drag (only the grip button carries
    // listeners, and even it needs a real movement).
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    // Touch: long-press to drag so swipes still scroll.
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 6 },
    }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const handleColumnDragStart = useCallback((event: DragStartEvent) => {
    setActiveColumnId(String(event.active.id));
    setOverColumnId(null);
  }, []);
  const handleColumnDragOver = useCallback((event: DragOverEvent) => {
    // Track the drop target for the insertion bar only — no
    // reordering and no persistence until drop.
    setOverColumnId(event.over ? String(event.over.id) : null);
  }, []);
  const handleColumnDragCancel = useCallback(() => {
    setActiveColumnId(null);
    setOverColumnId(null);
  }, []);
  const mergedOrderIds = useMemo(
    () =>
      mergeColumnOrder({
        defaultIds: fullDefaultIds,
        savedIds: savedOrder,
        pinnedIds: pinnedOrderIds,
      }),
    [fullDefaultIds, savedOrder, pinnedOrderIds]
  );
  // Resolve merged ids to render entries, applying visibility and
  // assigning paint positions in ONE pass: header cell #k and body
  // cell #k always come from the same entry. Actions consume no
  // paint slot; Dial cells paint from hardcoded geometry.
  const orderedColumns = useMemo((): ColumnOrderEntry[] => {
    const flowsById = new Map(allFlowColumns.map((c) => [flowOrderId(c), c]));
    const fieldsById = new Map(
      allBusinessOrdered.map((f) => [customFieldVisId(f.id), f])
    );
    const hidden = new Set(visibility.hiddenIds);
    const out: ColumnOrderEntry[] = [];
    let paint = 0;
    for (const id of mergedOrderIds) {
      if (id === ACTIONS_ORDER_ID) {
        if (canSendMessages)
          out.push({ id, kind: 'actions', paintIndex: null });
        continue;
      }
      if (id === ROW_VIS_ID) {
        if (rowVisible) out.push({ id, kind: 'row', paintIndex: paint++ });
        continue;
      }
      const col = flowsById.get(id);
      if (col) {
        if (hidden.has(flowColumnVisId(col.key))) continue;
        out.push({
          id,
          kind: 'flow',
          col,
          dialAfter: col.system && col.key === 'phone',
          paintIndex: paint++,
        });
        continue;
      }
      const field = fieldsById.get(id);
      if (field) {
        if (hidden.has(customFieldVisId(field.id))) continue;
        out.push({ id, kind: 'custom', field, paintIndex: paint++ });
        continue;
      }
      // Stale id (column removed after the order was saved) → dropped.
    }
    return out;
  }, [
    mergedOrderIds,
    allFlowColumns,
    allBusinessOrdered,
    canSendMessages,
    rowVisible,
    visibility.hiddenIds,
  ]);
  const visibleHeaderOrder = useMemo(
    (): Array<{
      visId: string;
      label: string;
      widthId: string;
      fallbackIds?: readonly string[];
    }> =>
      orderedColumns
        .filter((e) => e.paintIndex !== null)
        .map((e) => {
          if (e.kind === 'custom' && e.field) {
            return {
              visId: customFieldVisId(e.field.id),
              label: e.field.name,
              widthId: customFieldVisId(e.field.id),
            };
          }
          if (e.kind === 'flow' && e.col) {
            return {
              visId: flowColumnRenderKey(e.col),
              label: e.col.label,
              widthId: flowColumnVisId(e.col.key),
              fallbackIds: [flowColumnVisId(e.col.key)],
            };
          }
          return { visId: ROW_VIS_ID, label: 'Row', widthId: ROW_VIS_ID };
        }),
    [orderedColumns]
  );

  // Positional backgrounds index-aligned with visibleHeaderOrder:
  // backgrounds[i] paints headers[i], sequentially assigned so
  // every adjacent pair differs (palette cycles to another
  // existing color instead of naively repeating when exhausted —
  // first/last and the scrollable tail included). Rebuilt on
  // every hide/show/reorder/add via the order above. Hidden
  // columns keep their stored overrides in headerColors, so
  // unhiding restores their tint; visibility resets never touch
  // this sequence.
  const headerBackgrounds = useMemo(
    () =>
      assignHeaderBackgrounds(
        visibleHeaderOrder.map(({ visId, label, fallbackIds }) => ({
          visId,
          label,
          ...(fallbackIds ? { fallbackIds } : {}),
        })),
        headerColors
      ),
    [visibleHeaderOrder, headerColors]
  );

  // Legacy-id map for the Columns manager (dots, taken-color
  // blocking, picker): derived from the SAME positional sequence
  // the headers paint, keyed by render id plus legacy flow ids so
  // lookups by either identity resolve to the painted color. The
  // TABLE headers never read this map — they paint positionally
  // from headerBackgrounds, so no key miss can fall back to the
  // per-column green default.
  const headerMap = useMemo(() => {
    const map: Record<string, string> = {};
    visibleHeaderOrder.forEach((entry, i) => {
      map[entry.visId] = headerBackgrounds[i];
      for (const legacy of entry.fallbackIds ?? []) {
        if (!(legacy in map)) map[legacy] = headerBackgrounds[i];
      }
    });
    return map;
  }, [visibleHeaderOrder, headerBackgrounds]);

  // Header paint by RENDERED POSITION (never by key lookup): the
  // caller passes the header's index in visibleHeaderOrder, so a
  // system/flow key collision can never share one slot and no
  // fallback can repaint neighbours with the default green.
  // Widths still resolve by stable legacy id.
  const headStyleAt = useCallback(
    (index: number) => {
      const entry = visibleHeaderOrder[index];
      const background = headerBackgrounds[index];
      return {
        ...columnWidthStyle(entry?.widthId ?? '', effectiveColumnWidths),
        backgroundColor: background,
        color: headerTextColor(background),
      };
    },
    [visibleHeaderOrder, headerBackgrounds, effectiveColumnWidths]
  );

  // Shared header/body renderers: BOTH grid loops below iterate
  // orderedColumns, so header cell #k and body cell #k always come
  // from the same stable-id entry. Paint positions come from
  // entry.paintIndex — never from loop-local arithmetic — and all
  // value lookups resolve by stable id, so a reorder can never
  // separate a header from its data.
  // Sortable ids: every rendered header except the structural
  // row-actions column (never wrapped, never draggable). Pinned
  // entries (No., Name) stay registered with `disabled` so they
  // can neither be dragged nor receive drops.
  const sortableColumnIds = useMemo(
    () => orderedColumns.filter((e) => e.kind !== 'actions').map((e) => e.id),
    [orderedColumns]
  );
  const pinnedColumnIdSet = useMemo(
    () => new Set(pinnedOrderIds),
    [pinnedOrderIds]
  );
  const handleColumnDragEnd = useCallback(
    (event: DragEndEvent) => {
      const activeId = String(event.active.id);
      const overId = event.over ? String(event.over.id) : null;
      setActiveColumnId(null);
      setOverColumnId(null);
      if (overId === null || activeId === overId || savingOrder) return;
      const ids = [...mergedOrderIds];
      const from = ids.indexOf(activeId);
      const to = ids.indexOf(overId);
      if (from < 0 || to < 0) return;
      // Pinned entries lead the merged list: clamp the insertion
      // point past them so no drop (pointer or keyboard) can move
      // a column before or between No./Name/actions.
      let pinnedCount = 0;
      for (const id of ids) {
        if (pinnedColumnIdSet.has(id)) pinnedCount++;
        else break;
      }
      const next = arrayMove(ids, from, Math.max(to, pinnedCount));
      if (next.every((id, i) => id === ids[i])) return;
      setSavingOrder(true);
      void saveOrder(next).then(
        () => {
          setSavingOrder(false);
          toast.success('Column order saved.');
        },
        () => {
          // The hook already rolled back to the previous order.
          setSavingOrder(false);
          toast.error('Could not save the column order. Reverted.');
        }
      );
    },
    [mergedOrderIds, pinnedColumnIdSet, savingOrder, saveOrder]
  );
  const handleResetColumnOrder = useCallback(() => {
    if (resettingOrder) return;
    setResettingOrder(true);
    void resetOrder().then(
      () => {
        setResettingOrder(false);
        toast.success('Column order reset to default.');
      },
      () => {
        setResettingOrder(false);
        toast.error('Could not reset the column order.');
      }
    );
  }, [resetOrder, resettingOrder]);

  const renderHeaderEntry = (entry: ColumnOrderEntry) => {
    // Writers only (and never mid-save): viewers and pinned
    // columns render a fully inert header — no grip, no drag, no
    // drop. Pinned entries additionally force `disabled` so No.
    // and Name can never be a drop target either.
    const dragDisabled = !canSendMessages || savingOrder;
    const insertionFor = (id: string) =>
      overColumnId === id && activeColumnId !== null && activeColumnId !== id;
    if (entry.kind === 'actions') {
      return (
        <TableHead
          key={entry.id}
          className="border-border sticky top-0 z-20 h-16 w-12 border-r border-b px-2 align-middle"
          aria-label="Row actions"
        >
          <span className="sr-only">Actions</span>
        </TableHead>
      );
    }
    if (entry.kind === 'row') {
      return (
        <SortableWorkspaceHeaderCell
          key={entry.id}
          id={entry.id}
          label="No."
          disabled
          onHeaderNode={(el) => {
            noHeadRef.current = el;
          }}
          // z-30 (not z-20 like the scrolling headers):
          // with equal z-index, later-DOM scrolling
          // headers would paint OVER this frozen one as
          // they slide left. Above frozen body (z-[1]).
          className={cn(
            'border-border sticky top-0 z-30 h-11 truncate border-r border-b px-3 align-middle text-[13px] font-semibold last:border-r-0',
            frozenEdgeLeft,
            frozenEdgeRight
          )}
          style={{
            ...headStyleAt(entry.paintIndex),
            ...(freezeReady ? { left: 0 } : null),
          }}
          showInsertionBar={false}
        >
          No.
          {canSendMessages && (
            <ColumnResizeHandle
              columnKey={ROW_VIS_ID}
              onResize={handleResizeWidth}
              onCommit={handleCommitWidth}
              onActiveChange={(active) =>
                setResizingKey(active ? ROW_VIS_ID : null)
              }
            />
          )}
        </SortableWorkspaceHeaderCell>
      );
    }
    if (entry.kind === 'custom') {
      const f = entry.field;
      return (
        <SortableWorkspaceHeaderCell
          key={entry.id}
          id={entry.id}
          label={f.name}
          disabled={dragDisabled}
          className={cn(
            'border-border sticky top-0 z-20 h-11 truncate border-r border-b px-3 align-middle text-[13px] font-semibold whitespace-nowrap last:border-r-0',
            // Customer Response / Next Action headers
            // center their labels within the full
            // 448px cell (the resize handle is
            // absolutely positioned, so it never
            // offsets centering). Header-only: body
            // text stays left-aligned.
            isWideTextColumnName(f.name) && 'text-center'
          )}
          style={headStyleAt(entry.paintIndex)}
          showInsertionBar={insertionFor(entry.id)}
        >
          {formatColumnLabel(f.name)}
          {isLeadQualityField(f) && (
            <span
              className="text-muted-foreground ml-1 inline-flex align-middle"
              title={LEAD_QUALITY_TOOLTIP}
              aria-label={LEAD_QUALITY_TOOLTIP}
              role="img"
            >
              <Info className="size-3.5" aria-hidden />
            </span>
          )}
          {canSendMessages && (
            <ColumnResizeHandle
              columnKey={customFieldVisId(f.id)}
              onResize={handleResizeWidth}
              onCommit={handleCommitWidth}
              onActiveChange={(active) =>
                setResizingKey(active ? customFieldVisId(f.id) : null)
              }
            />
          )}
        </SortableWorkspaceHeaderCell>
      );
    }
    // Flow column (entry.kind === 'flow'): identity-based rendering
    // exactly as before — system Name freezes, Dial stays attached
    // to Phone via the shared predicate, Meta renames keep working.
    const c = entry.col;
    const visId = flowColumnVisId(c.key);
    // Meta Lead Ads tables only: Instant Form
    // question columns get a header menu (Rename /
    // Restore). System columns, the Source column,
    // and every Flow Table header render exactly
    // as before.
    const renamable =
      payload?.meta.kind === 'meta_lead_ads' &&
      isRenamableMetaColumn({ key: c.key, system: c.system });
    const customLabel = renamable ? (headerLabels[visId] ?? null) : null;
    // Dial is an application action column for EVERY
    // Workspace table (Meta Lead Ads, Flow, and any
    // other table with a Phone Number column): it
    // renders immediately after the Phone Number
    // system column, is not part of
    // flowColumnsVisible, carries no resize handle
    // / visibility id / header color, and is never
    // sent to Google Sheets.
    const showDialAfter = c.system && c.key === 'phone';
    // The system Name column freezes beside No.:
    // identity-based (system + key), never the
    // label, so a flow-collected "Name" question
    // keeps scrolling.
    const isNameCol = c.system && c.key === 'name';
    return (
      <SortableWorkspaceHeaderCell
        key={entry.id}
        id={entry.id}
        label={c.label}
        disabled={isNameCol || dragDisabled}
        onHeaderNode={
          isNameCol
            ? (el) => {
                nameHeadRef.current = el;
              }
            : undefined
        }
        // Frozen Name stacks like No. (z-30, above the
        // z-20 scrolling headers); every other flow
        // header keeps z-20 and slides underneath.
        // Frozen Name also owns its edge lines (see
        // frozenEdgeRight); scrollers never get them.
        className={cn(
          'border-border sticky top-0 h-11 truncate border-r border-b px-3 align-middle text-[13px] font-semibold whitespace-nowrap last:border-r-0',
          isNameCol ? 'z-30' : 'z-20',
          isNameCol && frozenEdgeRight
        )}
        style={
          isNameCol && freezeReady
            ? { ...headStyleAt(entry.paintIndex), left: nameLeft }
            : headStyleAt(entry.paintIndex)
        }
        showInsertionBar={!isNameCol && insertionFor(entry.id)}
        dialAfter={
          showDialAfter ? (
            <TableHead
              key={dialOrderId(entry.id)}
              scope="col"
              className="border-border [html[data-mode=dark]_&]:bg-muted sticky top-0 z-20 h-11 border-r border-b bg-[#F1F5F9] px-3 text-center align-middle text-[13px] font-semibold whitespace-nowrap last:border-r-0"
              style={{ minWidth: 112, width: 128 }}
            >
              <span className="block whitespace-nowrap">Dial</span>
            </TableHead>
          ) : undefined
        }
      >
        {renamable ? (
          <MetaColumnHeaderMenu
            columnKey={c.key}
            originalLabel={c.label}
            displayLabel={customLabel ?? formatColumnLabel(c.label)}
            customLabel={customLabel}
            onRename={(label) => handleSaveHeaderLabel(c.key, label)}
            onRestore={() => handleSaveHeaderLabel(c.key, null)}
          />
        ) : (
          formatColumnLabel(c.label)
        )}
        {canSendMessages && (
          <ColumnResizeHandle
            columnKey={visId}
            onResize={handleResizeWidth}
            onCommit={handleCommitWidth}
            onActiveChange={(active) => setResizingKey(active ? visId : null)}
          />
        )}
      </SortableWorkspaceHeaderCell>
    );
  };

  const renderBodyEntry = (
    entry: ColumnOrderEntry,
    row: FlowTableRow,
    rowIndex: number
  ) => {
    if (entry.kind === 'actions') {
      return (
        <TableCell
          key={entry.id}
          className="border-border w-12 border-r px-2 last:border-r-0"
        >
          <RowActionsMenu
            rowLabel={row.name ?? row.phone ?? 'row'}
            isPinned={pinnedIds.has(row.runId)}
            pending={rowActionPending.has(row.runId)}
            onTogglePin={() => handleTogglePin(row.runId)}
            onHide={() => handleHideRow(row.runId)}
          />
        </TableCell>
      );
    }
    if (entry.kind === 'row') {
      return (
        <TableCell
          key={entry.id}
          className={cn(
            'border-border text-muted-foreground border-r px-4 text-sm tabular-nums last:border-r-0',
            freezeReady && 'sticky left-0 z-[1]',
            // Own edge lines (see frozenEdgeRight):
            // stuck or not, the No. column keeps its
            // separators at every scroll position.
            frozenEdgeLeft,
            frozenEdgeRight,
            frozenTint(row)
          )}
          style={
            freezeReady
              ? {
                  ...columnWidthStyle(ROW_VIS_ID, effectiveColumnWidths),
                  left: 0,
                }
              : columnWidthStyle(ROW_VIS_ID, effectiveColumnWidths)
          }
        >
          {workspaceRowNumber({
            page,
            pageSize,
            index: rowIndex,
          }).toLocaleString()}
        </TableCell>
      );
    }
    if (entry.kind === 'custom') {
      const f = entry.field;
      // Body custom cells render only with a selected flow (the
      // Body custom cells render only with a selected flow (the
      // header still paints — same asymmetry as before the shared
      // order refactor).
      if (flowId === null) return null;
      return (
        <TableCell
          key={entry.id}
          className={cn(
            'border-border overflow-hidden border-r last:border-r-0',
            // Doubled natural cap for the two
            // long-text columns (2 × max-w-56 =
            // max-w-112 = 448px): twice the room
            // with no clipping or overlap, and
            // the grid keeps scrolling as one.
            // Customer Response / Next Action
            // cells additionally wrap up to 2
            // lines (see twoLineClamp below):
            // whitespace-normal overrides the
            // table primitive's nowrap so text
            // wraps within the 448px; px-3/py-2
            // sets 12px horizontal + 8px
            // vertical padding (vertical centering
            // comes from the primitive's
            // align-middle). Every other column
            // keeps max-w-56 + natural width.
            isWideTextColumnName(f.name)
              ? 'max-w-112 px-3 py-2 whitespace-normal'
              : 'max-w-56 px-2.5 py-1.5 text-[13px]'
          )}
          style={columnWidthStyle(
            customFieldVisId(f.id),
            effectiveColumnWidths
          )}
        >
          <CustomCell
            flowId={flowId}
            runId={row.runId}
            field={f}
            stored={
              overridesForRequest[row.runId]?.[f.id] ??
              payload?.customValues?.[row.runId]?.[f.id] ??
              (leadReceivedField?.id === f.id
                ? (receivedDefaults[row.runId] ?? null)
                : null)
            }
            crmAllowedFlowIds={crmAllowedFlowIds}
            canEdit={
              // Agents work their own Meta leads; reassignment of the
              // Assigned To cell requires the Manage Assignments grant
              // (same permission as Inbox reassignment — no View All
              // needed). Owners/admins keep existing access.
              canSendMessages &&
              !(
                isAgent &&
                isMetaTable &&
                isAssigneeField(f) &&
                !canManageAssignments
              )
            }
            onSaved={handleCustomSaved}
            members={teamMembers}
            twoLineClamp={isWideTextColumnName(f.name)}
            // Meta Lead Ads Tables only: clicking the
            // follow-up cell opens the Schedule Follow-up
            // dialog directly with the row's lead details
            // and current value. Every other column — and
            // every Flow Table — keeps the existing inline
            // editing.
            onEditIntercept={
              isMetaTable &&
              followupFieldId !== null &&
              f.id === followupFieldId
                ? () =>
                    openFollowupForRow(
                      row,
                      f.id,
                      overridesForRequest[row.runId]?.[f.id] ??
                        payload?.customValues?.[row.runId]?.[f.id] ??
                        null
                    )
                : undefined
            }
            // Meta Lead Ads Tables only: manual
            // assignment goes through the audited
            // endpoint (write + history). Every
            // other column — and every Flow Table
            // — keeps the generic save path.
            saveAssignee={
              isMetaTable && isAssigneeField(f)
                ? async (raw) => manualAssignMetaLead(row.runId, raw)
                : undefined
            }
          />
        </TableCell>
      );
    }
    // Flow column (entry.kind === 'flow').
    const c = entry.col;
    // Flow-derived cells edit through Workspace
    // overrides (originals stay in row.answers);
    // system columns keep their plain rendering.
    // Display = override ?? original, resolved
    // per row from the table payload.
    const rowOverrides = payload?.flowOverrides?.[row.runId];
    const overrideFor =
      rowOverrides !== undefined &&
      Object.prototype.hasOwnProperty.call(rowOverrides, c.key)
        ? (rowOverrides[c.key] ?? null)
        : undefined;
    // Attachment cells: resolve the existing file
    // URL (media message match, else a URL value)
    // so FlowAnswerCell can render the filename as
    // a link opening the file in a new tab. Null →
    // ordinary text cell, unchanged.
    const rawCellValue =
      overrideFor !== undefined ? overrideFor : (row.answers[c.key] ?? '');
    const cellFileUrl = resolveAttachmentUrl(
      payload?.mediaByConversation ?? {},
      row.conversationId,
      rawCellValue
    );
    // Every Workspace table: Dial action cell
    // right after Phone Number. Application-only
    // (never a sheet field, never editable, never
    // stored).
    const showDialAfter = c.system && c.key === 'phone';
    // The system Name column freezes beside No.
    // (identity-based, like its header): opaque
    // tint mirroring the row wash so scrolled
    // columns slide underneath it.
    const freezeName = c.system && c.key === 'name';
    return (
      <Fragment key={entry.id}>
        <TableCell
          key={flowColumnRenderKey(c)}
          className={cn(
            'border-border max-w-56 truncate border-r px-2.5 py-1.5 text-[13px] last:border-r-0',
            freezeName && freezeReady && 'sticky z-[1]',
            freezeName && frozenEdgeRight,
            freezeName && frozenTint(row)
          )}
          style={
            freezeName && freezeReady
              ? {
                  ...columnWidthStyle(
                    flowColumnVisId(c.key),
                    effectiveColumnWidths
                  ),
                  left: nameLeft,
                }
              : columnWidthStyle(flowColumnVisId(c.key), effectiveColumnWidths)
          }
        >
          {!c.system && flowId !== null ? (
            <FlowAnswerCell
              flowId={flowId}
              runId={row.runId}
              columnKey={c.key}
              label={formatColumnLabel(c.label)}
              options={c.options ?? null}
              original={row.answers[c.key] ?? null}
              rawOriginal={
                payload?.meta?.kind === 'meta_lead_ads'
                  ? (row.rawAnswers?.[c.key] ?? null)
                  : undefined
              }
              override={overrideFor}
              fileUrl={cellFileUrl}
              canEdit={canSendMessages}
              onChanged={reloadTable}
            />
          ) : c.system && c.key === 'latest_recording' ? (
            <LatestRecordingCell
              entry={
                payload?.latestRecordingByContact?.[row.contactId ?? ''] ?? null
              }
            />
          ) : (
            cellText(row, c)
          )}
        </TableCell>
        {showDialAfter && (
          <TableCell
            key={dialOrderId(entry.id)}
            className="border-border border-r px-2 py-1.5 text-center align-middle whitespace-nowrap last:border-r-0"
            style={{ minWidth: 112, width: 128 }}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="inline-flex justify-center">
              <DialAction
                phone={row.phone}
                contactId={row.contactId}
                flowId={flowId}
                runId={row.runId}
              />
            </span>
          </TableCell>
        )}
      </Fragment>
    );
  };

  // Synced horizontal scrolling + frozen leading columns. One
  // scroller owns the truth (the Table primitive's inner
  // container); the single bottom thumb strip, Shift+wheel, and
  // trackpad input all read/write it, so nothing desynchronizes.
  // The native horizontal track is user-hidden (overflow-x) so
  // exactly one scrollbar is ever visible — the axis stays
  // programmatically scrollable (see globals.css + useShiftWheel).
  // Frozen offsets are MEASURED from the rendered header cells
  // (never hardcoded): No. pins at the viewport edge, Name pins
  // right after it. tableKey re-attaches observers whenever the
  // rows, columns, flow, or page change.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const tableKey = `${flowId ?? ''}|${page}|${pageSize}|${visibleRows.length}|${visibleHeaderOrder.length}`;
  // The viewport div IS the scroller: globals.css neutralizes the
  // Table primitive's inner container to `visible` so exactly one
  // native scrollbar pair serves the grid (see the scroll test's
  // "one scrollbar" assertion).
  const getScroller = useCallback((): HTMLElement | null => {
    return viewportRef.current;
  }, []);
  const getTable = useCallback((): HTMLElement | null => {
    const el = viewportRef.current?.querySelector('table');
    return el instanceof HTMLElement ? el : null;
  }, []);
  const { noHeadRef, nameHeadRef, metrics } = useTableFreezeMetrics(
    viewportRef,
    tableKey
  );
  useShiftWheel(viewportRef, tableKey);
  // Column-drag edge auto-scroll (see useColumnDragAutoscroll):
  // the overflow-x-hidden viewport cannot self-scroll under
  // dnd-kit, so the drag nudges it near either edge instead.
  useColumnDragAutoscroll(viewportRef, activeColumnId !== null);
  // Name's sticky offset = the measured No. width (0 when No. is
  // hidden).
  const nameLeft = rowVisible ? metrics.noWidth : 0;
  // Sticky positioning applies only once geometry is measured;
  // a first render can never pin Name over No. at offset 0.
  const freezeReady = metrics.viewportWidth > 0;
  // Cell-owned vertical separators for the frozen No./Name columns.
  // The table uses collapsed borders, whose shared boundary lines
  // are owned by the grid — not the cell — so a stuck cell cannot
  // guarantee its own edge lines while opaque scrolling columns
  // slide beneath it. These 1px ::before/::after lines paint inside
  // the frozen cells themselves (which stack above all scrollers),
  // travel with them, and span the full cell height at every scroll
  // position. Same border token, zero layout effect. The existing
  // border-r classes stay untouched as fallback.
  const frozenEdgeRight =
    'after:absolute after:inset-y-0 after:right-0 after:w-px after:bg-border after:content-[""]';
  const frozenEdgeLeft =
    'before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-border before:content-[""]';
  // Opaque tint mirroring the row's own wash so scrolling content
  // never shows through frozen cells. Same precedence as the row
  // (highlight wins over pinned wins over card), without the
  // row-edge accent (that paints on the row box itself).
  const frozenTint = (row: FlowTableRow) =>
    cn(
      'bg-card transition-colors hover:bg-muted/50',
      pinnedIds.has(row.runId) && 'bg-amber-50/70 dark:bg-amber-950/20',
      highlightContactId !== null &&
        row.contactId === highlightContactId &&
        'bg-blue-100/70 duration-1000 dark:bg-blue-500/15'
    );

  // Live width during a drag (no fetch); persist on release.
  // Unchanged releases skip the PUT; failures revert + toast.
  const handleResizeWidth = useCallback(
    (columnKey: string, widthPx: number) => {
      setColumnWidths((prev) =>
        prev[columnKey] === widthPx ? prev : { ...prev, [columnKey]: widthPx }
      );
    },
    []
  );

  const handleCommitWidth = useCallback(
    async (columnKey: string, widthPx: number) => {
      if (!flowId) return;
      const previous = columnWidths[columnKey];
      if (previous === widthPx) return;
      try {
        const res = await fetch(`/api/flows/${flowId}/column-widths`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ column_key: columnKey, width_px: widthPx }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            (payload as { error?: string }).error ?? 'Could not save the width.'
          );
        }
      } catch (err) {
        setColumnWidths((prev) => {
          const next = { ...prev };
          if (previous === undefined) delete next[columnKey];
          else next[columnKey] = previous;
          return next;
        });
        toast.error(
          err instanceof Error ? err.message : 'Could not save the width.'
        );
      }
    },
    [flowId, columnWidths]
  );

  // Row pin/hide mutations (agent+ only — the menus render for
  // writers). Optimistic like header colors: paint immediately,
  // roll back the snapshot + toast when the server rejects, then
  // refetch prefs + table on success (counts and cross-page pin
  // order come from the server). In-flight runs skip duplicate
  // taps; hiding never deletes, archives, completes, or modifies
  // any lead or flow-run record — it only flips a personal flag.
  const markRowPending = useCallback((key: string, on: boolean) => {
    setRowActionPending((prev) => {
      if (prev.has(key) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const mutateRowPref = useCallback(
    async (
      runId: string,
      patch: { pinned?: boolean; hidden?: boolean },
      messages: { success: string; failure: string }
    ) => {
      if (!flowId || rowActionPending.has(runId)) return;
      const prevPinned = pinnedIds;
      const prevHidden = hiddenRows;
      if (patch.pinned !== undefined) {
        const pinned = patch.pinned;
        setPinnedIds((prev) => {
          const next = new Set(prev);
          if (pinned) next.add(runId);
          else next.delete(runId);
          return next;
        });
      }
      if (patch.hidden !== undefined) {
        if (patch.hidden) {
          const row = payload?.rows.find((r) => r.runId === runId);
          const info: HiddenRowInfo = {
            flow_run_id: runId,
            name: row?.name ?? null,
            phone: row?.phone ?? null,
          };
          setHiddenRows((prev) =>
            prev.some((h) => h.flow_run_id === runId) ? prev : [...prev, info]
          );
        } else {
          setHiddenRows((prev) => prev.filter((h) => h.flow_run_id !== runId));
        }
      }
      markRowPending(runId, true);
      try {
        const res = await fetch(`/api/flows/${flowId}/row-prefs`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flow_run_id: runId, ...patch }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(
            (body as { error?: string }).error ?? messages.failure
          );
        }
        toast.success(messages.success);
        await reloadRowPrefs();
        reloadTable();
      } catch (err) {
        setPinnedIds(prevPinned);
        setHiddenRows(prevHidden);
        toast.error(err instanceof Error ? err.message : messages.failure);
      } finally {
        markRowPending(runId, false);
      }
    },
    [
      flowId,
      rowActionPending,
      pinnedIds,
      hiddenRows,
      payload,
      markRowPending,
      reloadRowPrefs,
      reloadTable,
    ]
  );

  const handleTogglePin = useCallback(
    (runId: string) => {
      const pinned = pinnedIds.has(runId);
      void mutateRowPref(
        runId,
        { pinned: !pinned },
        pinned
          ? { success: 'Row unpinned', failure: 'Could not unpin the row.' }
          : {
              success: 'Row pinned to the top',
              failure: 'Could not pin the row.',
            }
      );
    },
    [pinnedIds, mutateRowPref]
  );

  const handleHideRow = useCallback(
    (runId: string) => {
      void mutateRowPref(
        runId,
        { hidden: true },
        { success: 'Row hidden', failure: 'Could not hide the row.' }
      );
    },
    [mutateRowPref]
  );

  const handleRestoreRow = useCallback(
    (runId: string) => {
      void mutateRowPref(
        runId,
        { hidden: false },
        { success: 'Row restored', failure: 'Could not restore the row.' }
      );
    },
    [mutateRowPref]
  );

  const handleRestoreAllHidden = useCallback(async () => {
    // '__all__' is the bulk-restore pending key: run ids are UUIDs,
    // so it can never collide with a real row's pending entry.
    if (!flowId || rowActionPending.has('__all__') || hiddenRows.length === 0)
      return;
    const prevHidden = hiddenRows;
    setHiddenRows([]);
    markRowPending('__all__', true);
    try {
      const res = await fetch(`/api/flows/${flowId}/row-prefs`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all_hidden: true }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(
          (body as { error?: string }).error ?? 'Could not restore hidden rows.'
        );
      }
      const { restored } = (await res.json().catch(() => ({}))) as {
        restored?: unknown;
      };
      toast.success(
        typeof restored === 'number' && restored > 0
          ? `Restored ${restored} hidden row${restored === 1 ? '' : 's'}`
          : 'Hidden rows restored'
      );
      await reloadRowPrefs();
      reloadTable();
    } catch (err) {
      setHiddenRows(prevHidden);
      toast.error(
        err instanceof Error ? err.message : 'Could not restore hidden rows.'
      );
    } finally {
      markRowPending('__all__', false);
    }
  }, [
    flowId,
    rowActionPending,
    hiddenRows,
    markRowPending,
    reloadRowPrefs,
    reloadTable,
  ]);

  // Selector options: All Meta Leads first (virtual, never hidden),
  // then the visible tables. `allFlows` stays the real tables only
  // (Manage Options never hides the virtual view).
  const selectorFlows = useMemo(() => {
    const visible = visibleFlows ?? [];
    return [{ id: ALL_META_LEADS_ID, name: ALL_META_LEADS_LABEL }, ...visible];
  }, [visibleFlows]);

  const displayNameForSelector = useCallback(
    (name: string | null | undefined) => {
      if (name === ALL_META_LEADS_LABEL) return ALL_META_LEADS_LABEL;
      return flowDisplayName(name);
    },
    []
  );

  return (
    <div className={cn('space-y-4', dmSans.className)}>
      {workspaceDenied ? (
        <div className="mx-auto max-w-xl py-10 text-center">
          <p className="text-sm text-muted-foreground">Workspace is not enabled for your account. Contact your owner or admin. Plus Workspace remains available from the sidebar.</p>
        </div>
      ) : (
      <>
      <WorkspacePageHeader
        subtitle={
          /* Meta Lead Ads tables hide this subtitle; Flow Tables
             keep it exactly as before. */
          isAllMetaLeads || payload?.meta.kind === 'meta_lead_ads'
            ? undefined
            : 'One live table per flow — every run, completed or not.'
        }
        kindLabel={
          /* Meta Lead Ads tables show no badge beside the Workspace
             title; Flow Tables keep their badge exactly as before. */
          isAllMetaLeads || payload?.meta.kind === 'meta_lead_ads'
            ? null
            : payload
              ? 'Flow'
              : null
        }
        selector={
          flows !== null && flows.length > 0 ? (
            <WorkspaceTableSelector
              flows={selectorFlows}
              allFlows={flows}
              hiddenIds={hiddenTableIds}
              canManage={isOwner}
              savingHidden={savingHiddenTables}
              onSaveHidden={isOwner ? handleSaveHiddenTables : undefined}
              flowId={flowId}
              onSelect={selectFlow}
              wide={isMetaTable}
              displayName={displayNameForSelector}
            />
          ) : null
        }
      />
      {/* All Meta Leads aggregated follow-up cards — identical
          styling and bucket-filter semantics as individual Meta
          tables, aggregated across every Meta Lead Ads form. */}
      {isAllMetaLeads ? (
        <AllMetaFollowupKpis
          refreshSeq={refreshSeq}
          activeBucket={kpiBucket}
          onSelectBucket={selectKpiBucket}
        />
      ) : null}
      {/* Follow-up workload KPIs: account- and table-scoped counts of
          the canonical "Next Follow-up Date & Time" values across ALL
          leads (never the visible page). Meta tables with the column
          only — Flow Tables keep their exact previous layout.
          Clicking a card filters the Leads table below by that
          bucket; clicking it again clears the filter. All Meta Leads
          uses its own KPI cards above. */}
      {isMetaTable && !isAllMetaLeads && followupFieldId && flowId ? (
        <WorkspaceFollowupKpis
          key={`${flowId}:${followupFieldId}`}
          flowId={flowId}
          followupFieldId={followupFieldId}
          refreshSeq={refreshSeq}
          activeBucket={kpiBucket}
          onSelectBucket={selectKpiBucket}
        />
      ) : null}
      {isMetaTable && (followupFieldId || isAllMetaLeads) ? (
        kpiBucket === null ? (
          <p className="text-muted-foreground text-xs">
            Click any card to filter leads by follow-up schedule. Click the
            selected card again to clear the filter.
          </p>
        ) : (
          <div className="flex items-center gap-2 text-xs" aria-live="polite">
            <span className="text-muted-foreground">
              Showing{' '}
              {isAllMetaLeads
                ? (allPayload?.meta.total ?? 0)
                : (payload?.meta.total ?? 0)}{' '}
              {kpiBucket === null ? 'leads' : KPI_BUCKET_NOUNS[kpiBucket]}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => selectKpiBucket(null)}
              className="h-6 px-2 text-xs"
            >
              Clear filter
            </Button>
          </div>
        )
      ) : null}
      {flows === null ? (
        <Skeleton className="h-10 w-72" />
      ) : flowsError ? (
        <p className="text-destructive text-sm" role="alert">
          {flowsError}
        </p>
      ) : flows.length === 0 ? (
        <EmptyState
          icon={Table2}
          title={isAgent ? 'No leads yet' : 'No flows yet'}
          hint={
            isAgent
              ? "Leads in your account's Meta tables will appear here."
              : 'Create a flow first — each flow gets its own table here.'
          }
        />
      ) : (
        <>
          {isAllMetaLeads ? (
            isMobile ? (
              <div className="flex flex-col gap-3">
                {allLoading && !allPayload ? (
                  <Skeleton className="h-64 w-full" />
                ) : allTableError ? (
                  <p className="text-destructive text-sm" role="alert">
                    {allTableError}
                  </p>
                ) : allVisibleRows.length === 0 ? (
                  <EmptyState
                    icon={Table2}
                    title={
                      kpiBucket !== null
                        ? KPI_EMPTY_TITLES[kpiBucket]
                        : 'No runs yet'
                    }
                    hint="New leads appear here automatically."
                  />
                ) : (
                  <>
                    <WorkspaceMobileList
                      items={allMobileItems}
                      selectedRunId={selected?.runId ?? null}
                      highlightContactId={highlightContactId}
                      startIndex={page * pageSize}
                      onSelect={(runId) => {
                        const row = allVisibleRows.find(
                          (r) => r.runId === runId
                        );
                        if (row) selectAllRow(row);
                      }}
                    />
                    <WorkspaceMobilePagination
                      page={page}
                      totalPages={Math.max(
                        1,
                        Math.ceil((allPayload?.meta.total ?? 0) / pageSize)
                      )}
                      total={allPayload?.meta.total ?? 0}
                      pageSize={pageSize}
                      rowsOnPage={allVisibleRows.length}
                      disabled={allLoading}
                      onPage={setPage}
                      onPageSize={(size) => selectPageSize(String(size))}
                    />
                  </>
                )}
              </div>
            ) : (
            <AllMetaLeadsView
              search={search}
              onSearchChange={setSearch}
              appliedDate={appliedDate}
              appliedAssignee={appliedAssignee}
              appliedColumns={appliedColumns}
              onApplyFilters={applyFilters}
              teamMembers={teamMembers}
              columnFilterOptions={allColumnFilterOptions}
              tables={(allPayload?.tables ?? []).map((t) => ({
                flowId: t.flowId,
                tableName: t.tableName,
                formName: t.formName,
                enabled: t.enabled,
              }))}
              tableFilter={allTableFilter}
              onTableFilter={(v) => {
                setAllTableFilter(v);
                setPage(0);
                setSelected(null);
              }}
              stageFilter={allStageFilter}
              onStageFilter={(v) => {
                setAllStageFilter(v);
                setPage(0);
                setSelected(null);
              }}
              typeFilter={allTypeFilter}
              onTypeFilter={(v) => {
                setAllTypeFilter(v);
                setPage(0);
                setSelected(null);
              }}
              stageOptions={allStageOptions}
              typeOptions={allTypeOptions}
              rows={
                allVisibleRows as unknown as Array<{
                  runId: string;
                  flowId: string;
                  flowName: string | null;
                  tableName: string;
                  metaLeadId: string | null;
                  contactId: string | null;
                  conversationId: string | null;
                  name: string | null;
                  phone: string | null;
                  startedAt: string;
                  source: string | null;
                  formAnswers: Array<{
                    key: string;
                    question: string;
                    answer: string;
                    legacy: boolean;
                  }>;
                  assignedTo: string | null;
                  type: string | null;
                  stage: string | null;
                  callStatus: string | null;
                  followUpStatus: string | null;
                  nextFollowUp: string | null;
                  fieldIds: {
                    assignedTo: string | null;
                    type: string | null;
                    stage: string | null;
                    callStatus: string | null;
                    followUpStatus: string | null;
                    nextFollowUp: string | null;
                  };
                }>
              }
              total={allPayload?.meta.total ?? 0}
              page={page}
              pageSize={pageSize}
              onPage={setPage}
              onPageSize={(size) => selectPageSize(String(size))}
              loading={allLoading}
              error={allTableError}
              hiddenIds={allVisibility.hiddenIds}
              onToggleVisibility={allVisibility.toggle}
              onShowAllColumns={allVisibility.showAll}
              onResetColumns={allVisibility.reset}
              hiddenRows={allHiddenRows}
              onRestoreRow={handleAllRestoreRow}
              onRestoreAllHidden={handleAllRestoreAllHidden}
              onRowSelect={selectAllRow}
              canSendMessages={canSendMessages}
              isAgent={isAgent}
              canManageAssignments={canManageAssignments}
              onCustomSaved={handleAllCustomSaved}
              manualAssign={manualAssignMetaLead}
              onOpenFollowup={(row, fieldId, value) =>
                openFollowupForRow(row, fieldId, value, row.flowId)
              }
              valueOverrides={
                valueOverrides.key === allRequestKey ? valueOverrides.map : {}
              }
              customValues={allPayload?.customValues ?? {}}
              fieldsByFlow={allPayload?.fieldsByFlow ?? {}}
              latestRecordingByContact={
                allPayload?.latestRecordingByContact ?? {}
              }
              crmAllowedFlowIds={crmAllowedFlowIds}
              onTogglePin={handleAllTogglePin}
              onHideRow={handleAllHideRow}
              pinnedIds={pinnedIds}
              pendingIds={rowActionPending}
              kpiBucket={kpiBucket}
              kpiEmptyTitle={
                kpiBucket !== null ? KPI_EMPTY_TITLES[kpiBucket] : null
              }
              onClearKpiBucket={() => selectKpiBucket(null)}
            />
            )
          ) : (
            <>
              {/* Meta Lead Ads tables show one unified table (view=all),
              so the Completed/Incomplete tabs are hidden here.
              Flow Tables keep the tabs exactly as before. */}
              {!isMetaTable && (
                <div
                  className="flex items-center gap-1.5"
                  role="tablist"
                  aria-label="Completion filter"
                >
                  {VIEWS.map((v) => (
                    <Button
                      key={v.id}
                      role="tab"
                      aria-selected={view === v.id}
                      variant={view === v.id ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => selectView(v.id)}
                      className={cn(
                        'h-8 rounded-full px-3.5 text-sm font-medium',
                        view !== v.id &&
                          'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
                      )}
                    >
                      {v.label}
                    </Button>
                  ))}
                </div>
              )}

              {payload?.meta.kind === 'meta_lead_ads' ? null : payload?.meta
                  .completionNodeId ? (
                <p className="text-muted-foreground text-xs">
                  Completion point:{' '}
                  <code className="bg-muted rounded px-1 font-mono">
                    {payload.meta.completionNodeId}
                  </code>{' '}
                  — runs that reach it show as Completed.{' '}
                  <Link
                    href={`/flows/${payload.meta.flowId}`}
                    className="underline underline-offset-2"
                  >
                    Edit in flow builder
                  </Link>
                </p>
              ) : (
                payload && (
                  <p className="text-muted-foreground text-xs">
                    No custom completion point — runs show as Completed when
                    they reach END.{' '}
                    <Link
                      href={`/flows/${payload.meta.flowId}`}
                      className="underline underline-offset-2"
                    >
                      Set one in the flow builder
                    </Link>
                  </p>
                )
              )}

              <>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-row items-center gap-2">
                    <div className="min-w-0 flex-1 lg:max-w-sm">
                      <WorkspaceSearchField
                        value={search}
                        onChange={setSearch}
                      />
                    </div>
                    {/* Single actions menu: the only permanently visible
                  toolbar control for every secondary Workspace
                  action. Search and the table selector stay visible;
                  every tool below keeps its existing handler,
                  permissions, and behavior — the menu only groups
                  their entry points. Never reintroduce sheet
                  actions here. */}
                    <div className="flex shrink-0 items-center gap-2 lg:ml-auto">
                      {isMetaTable && !isAllMetaLeads && flowId ? (
                        exportOpen ? (
                          <MetaExportDialog
                            tableId={flowId}
                            tableName={
                              payload?.meta?.flowName ??
                              activeFlowName ??
                              'Meta_Leads'
                            }
                            isAllView={false}
                            forms={[]}
                            teamMembers={teamMembers}
                            open={exportOpen}
                            onOpenChange={setExportOpen}
                          />
                        ) : null
                      ) : null}
                      <WorkspaceActionsMenu
                        filters={
                          <WorkspaceFilters
                            members={teamMembers}
                            appliedDate={appliedDate}
                            appliedAssignee={appliedAssignee}
                            appliedColumns={appliedColumns}
                            columnOptions={columnFilterOptions}
                            onApply={applyFilters}
                          />
                        }
                        columns={
                          <ColumnsMenu
                            flowId={flowId}
                            flowColumns={payload?.columns ?? []}
                            customFields={customFieldsScoped}
                            hiddenIds={visibility.hiddenIds}
                            onToggleVisibility={visibility.toggle}
                            onShowAll={visibility.showAll}
                            onReset={visibility.reset}
                            onEditField={(f) => {
                              setEditingField(f);
                              setAddColumnOpen(true);
                            }}
                            onChanged={reloadTable}
                            headerColors={headerColors}
                            onSaveHeaderColor={handleSaveHeaderColor}
                            canCustomizeColors={canSendMessages}
                            headerColorMap={headerMap}
                            onResetOrder={
                              canSendMessages
                                ? handleResetColumnOrder
                                : undefined
                            }
                            resettingOrder={resettingOrder}
                          />
                        }
                        hiddenRows={
                          canSendMessages ? (
                            <HiddenRowsMenu
                              hidden={hiddenRows}
                              pendingIds={rowActionPending}
                              restoreAllPending={rowActionPending.has(
                                '__all__'
                              )}
                              onRestore={handleRestoreRow}
                              onRestoreAll={handleRestoreAllHidden}
                            />
                          ) : undefined
                        }
                        showTravelSettings={flowId !== null}
                        onOpenTravelSettings={(mode) => {
                          setTravelViewMode(mode === 'view');
                          setTravelDialogOpen(true);
                        }}
                        canAddColumn={canEditSettings}
                        onAddColumn={() => {
                          setEditingField(null);
                          setAddColumnOpen(true);
                        }}
                        showAssignment={isOwner}
                        onOpenAssignment={(mode) => {
                          setAssignmentViewMode(mode === 'view');
                          setAssignmentDialogOpen(true);
                        }}
                        showExportExcel={
                          isMetaTable && !isAllMetaLeads && !!flowId
                        }
                        onExportExcel={() => setExportOpen(true)}
                      />
                    </div>
                  </div>
                  {hasActiveWorkspaceFilters({
                    dateRange: appliedDateRange,
                    assignee: appliedAssignee,
                    columns: appliedColumns,
                  }) ? (
                    <ActiveFilterChips
                      date={appliedDate}
                      assignee={appliedAssignee}
                      columns={appliedColumns}
                      members={teamMembers}
                      onClearDate={() =>
                        applyFilters(null, appliedAssignee, appliedColumns)
                      }
                      onClearAssignee={() =>
                        applyFilters(
                          appliedDate,
                          { type: 'all' },
                          appliedColumns
                        )
                      }
                      onClearColumn={(section: ActiveColumnSectionKey) =>
                        applyFilters(appliedDate, appliedAssignee, {
                          ...appliedColumns,
                          callStatus:
                            section === 'callStatus'
                              ? []
                              : appliedColumns.callStatus,
                          callsTried:
                            section === 'callsTried'
                              ? null
                              : appliedColumns.callsTried,
                          followUpStatus:
                            section === 'followUpStatus'
                              ? []
                              : appliedColumns.followUpStatus,
                          lastContact:
                            section === 'lastContact'
                              ? null
                              : appliedColumns.lastContact,
                          nextFollowUp:
                            section === 'nextFollowUp'
                              ? null
                              : appliedColumns.nextFollowUp,
                        })
                      }
                      onClearAll={() =>
                        applyFilters(
                          null,
                          { type: 'all' },
                          emptyColumnFilters()
                        )
                      }
                    />
                  ) : null}
                </div>

                {tableError ? (
                  <p className="text-destructive text-sm" role="alert">
                    {tableError}
                  </p>
                ) : deepLinkNotice ? (
                  <p
                    className="text-muted-foreground flex items-center gap-2 text-sm"
                    role="status"
                  >
                    <span>{deepLinkNotice}</span>
                    <button
                      type="button"
                      onClick={() => setDeepLinkNotice(null)}
                      className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                    >
                      Dismiss
                    </button>
                  </p>
                ) : loading && !payload ? (
                  <Skeleton className="h-64 w-full" />
                ) : !payload || payload.rows.length === 0 ? (
                  kpiBucket !== null ? (
                    <div className="flex flex-col items-center gap-2">
                      <EmptyState
                        icon={Table2}
                        title={KPI_EMPTY_TITLES[kpiBucket]}
                        hint="Try a different follow-up bucket — or clear the filter to see everything."
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => selectKpiBucket(null)}
                        className="h-7 px-2 text-xs"
                      >
                        Clear filter
                      </Button>
                    </div>
                  ) : hasActiveWorkspaceFilters({
                      dateRange: appliedDateRange,
                      assignee: appliedAssignee,
                      columns: appliedColumns,
                    }) ? (
                    <EmptyState
                      icon={Table2}
                      title="No matching runs"
                      hint="Try widening the date range or choosing a different assignee — or clear the filters to see everything."
                    />
                  ) : (
                    <EmptyState
                      icon={Table2}
                      title={
                        effectiveView === 'all'
                          ? 'No runs yet'
                          : effectiveView === 'completed'
                            ? 'No completed runs'
                            : 'No incomplete runs'
                      }
                      hint="New flow runs appear here automatically."
                    />
                  )
                ) : (
                  <>
                    {!isMobile && (
                    <div className="border-border bg-card overflow-hidden rounded-xl border">
                      {/*
                  Top thumb strip: a sibling ABOVE the vertical
                  viewport and directly below the search/filter
                  section (outside the row flow), so it stays
                  accessible while scrolling rows. Same scroller,
                  same styling/behaviour as the bottom strip —
                  both read/write the viewport's scrollLeft, so
                  they stay synchronized bidirectionally with no
                  extra state. Hidden when there is no horizontal
                  overflow.
              */}
                      <div className="border-border bg-card border-b">
                        <TableHScrollbar
                          getScroller={getScroller}
                          getTable={getTable}
                          contentKey={tableKey}
                          label="Top table scrollbar"
                          className="px-2 py-1"
                          hideWhenNoOverflow
                        />
                      </div>
                      {/*
                  Column drag-and-drop context wraps the whole scroll
                  viewport — never the native <table> itself. dnd-kit
                  renders screen-reader live-region divs as direct
                  children of DndContext, and a <div> may not appear
                  inside table/thead/tbody/tr (invalid HTML +
                  hydration warnings). Sortable headers below still
                  resolve through the same context.
              */}
                      <DndContext
                        sensors={columnSensors}
                        collisionDetection={closestCenter}
                        onDragStart={handleColumnDragStart}
                        onDragOver={handleColumnDragOver}
                        onDragEnd={handleColumnDragEnd}
                        onDragCancel={handleColumnDragCancel}
                      >
                        <SortableContext
                          items={sortableColumnIds}
                          strategy={horizontalListSortingStrategy}
                        >
                          <div
                            ref={viewportRef}
                            className={cn(
                              'workspace-table-viewport max-h-[70vh] overflow-x-hidden overflow-y-auto',
                              resizingKey !== null && 'select-none'
                            )}
                          >
                            <Table>
                              {/* Enterprise grid: the header row sticks to the
                      viewport top (top-0); the No. and Name columns
                      freeze horizontally at measured offsets (see
                      frozenTint/noWidth below) while the whole table
                      still scrolls as ONE unified grid. The
                      tr-level divider is neutralized (merged to
                      border-b-0 by tailwind-merge) in favour of the
                      th-level divider, which travels with the stuck
                      header. Each eligible header carries a subtle
                      grip handle (writers only) for drag-and-drop
                      reordering; No., Name, and row actions are
                      permanently pinned. A single thumb
                      strip sits below the vertical viewport as a
                      card-level sibling (see after </Table>) — always
                      visible, never in the row flow. */}
                              <TableHeader className="[&_tr]:border-b-0">
                                <TableRow>
                                  {/* One shared column order drives every header
                          AND body cell (see orderedColumns): header
                          #k and body #k always resolve from the same
                          stable-id entry, so reordering can never
                          separate a header from its data. */}
                                  {orderedColumns.map((entry) =>
                                    renderHeaderEntry(entry)
                                  )}
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {visibleRows.map((row, rowIndex) => (
                                  <TableRow
                                    key={row.runId}
                                    data-contact-id={row.contactId ?? undefined}
                                    className={cn(
                                      'cursor-pointer',
                                      // Pinned rows read subtly highlighted (light
                                      // amber wash) while keeping the row hover.
                                      pinnedIds.has(row.runId) &&
                                        'bg-amber-50/70 dark:bg-amber-950/20',
                                      // Temporary deep-link highlight: light blue
                                      // wash with a blue left accent, fading via
                                      // the row's own color transition. No badge,
                                      // no label — the wash alone identifies it.
                                      // (Border utilities only: the grid system
                                      // forbids shadow styling on this page.)
                                      highlightContactId !== null &&
                                        row.contactId === highlightContactId &&
                                        'border-l-4 border-l-blue-500 bg-blue-100/70 duration-1000 dark:bg-blue-500/15'
                                    )}
                                    onClick={() => setSelected(row)}
                                  >
                                    {/* Same shared order as the header above:
                            body cell #k resolves from the same entry
                            as header #k (stable id, never position). */}
                                    {orderedColumns.map((entry) =>
                                      renderBodyEntry(entry, row, rowIndex)
                                    )}
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                          <DragOverlay>
                            {activeColumnId ? (
                              <span className="bg-popover text-popover-foreground border-border inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[13px] font-semibold whitespace-nowrap">
                                <GripVertical
                                  className="size-3.5"
                                  aria-hidden
                                />
                                {(() => {
                                  const active = orderedColumns.find(
                                    (e) => e.id === activeColumnId
                                  );
                                  if (!active) return activeColumnId;
                                  if (active.kind === 'row') return 'No.';
                                  if (active.kind === 'custom')
                                    return formatColumnLabel(active.field.name);
                                  if (active.kind === 'flow')
                                    return formatColumnLabel(active.col.label);
                                  return activeColumnId;
                                })()}
                              </span>
                            ) : null}
                          </DragOverlay>
                        </SortableContext>
                      </DndContext>
                      {/* Single bottom thumb strip: a sibling BELOW the
                  vertical viewport — never inside the row flow — so
                  it is structurally always visible at the table's
                  bottom edge, whether the first, middle, or last
                  rows are in view. No sticky positioning involved:
                  visibility cannot depend on scroll position. A
                  plain block filling the card, so it aligns with
                  the table width without touching the sidebar or
                  overflowing the page; in-flow, never an overlay,
                  so it covers neither rows nor the pagination
                  below. Drives the viewport's own scroller (the
                  same element Shift+wheel and swipes share). */}
                      <div className="border-border bg-card border-t">
                        <TableHScrollbar
                          getScroller={getScroller}
                          getTable={getTable}
                          contentKey={tableKey}
                          label="Bottom table scrollbar"
                          className="px-2 py-1"
                        />
                      </div>
                      <WorkspacePagination
                        page={page}
                        totalPages={totalPages}
                        total={payload?.meta.total ?? 0}
                        pageSize={pageSize}
                        rowsOnPage={payload?.rows.length ?? 0}
                        disabled={loading}
                        onPage={setPage}
                        onPageSize={(size) => selectPageSize(String(size))}
                      />
                    </div>
                    )}
                    {isMobile && (
                      <>
                        <WorkspaceMobileList
                          items={flowMobileItems}
                          selectedRunId={selected?.runId ?? null}
                          highlightContactId={highlightContactId}
                          startIndex={page * pageSize}
                          onSelect={(runId) => {
                            const row = visibleRows.find(
                              (r) => r.runId === runId
                            );
                            if (row) setSelected(row);
                          }}
                        />
                        <WorkspaceMobilePagination
                          page={page}
                          totalPages={totalPages}
                          total={payload?.meta.total ?? 0}
                          pageSize={pageSize}
                          rowsOnPage={payload?.rows.length ?? 0}
                          disabled={loading}
                          onPage={setPage}
                          onPageSize={(size) => selectPageSize(String(size))}
                        />
                      </>
                    )}
                  </>
                )}
              </>
            </>
          )}
        </>
      )}

      <AddColumnDialog
        flowId={isAllMetaLeads ? null : flowId}
        editing={editingField}
        open={addColumnOpen}
        onOpenChange={(v) => {
          setAddColumnOpen(v);
          if (!v) setEditingField(null);
        }}
        onSaved={() => {
          setEditingField(null);
          reloadTable();
        }}
      />

      {/* Per-table Google Sheets configuration (Meta Lead Ads tables
          only — never rendered for Flow Tables). Keyed by flow so
          switching tables loads that table's own settings.
          Hidden in the All combined view (no single table). */}
      {isAllMetaLeads ? null : isMetaTable && flowId ? (
        <MetaTableSheetsDialog
          key={flowId}
          flowId={flowId}
          open={sheetDialogOpen}
          onOpenChange={setSheetDialogOpen}
        />
      ) : null}

      {/* Per-table Lead Assignment (Meta tables AND Flow tables).
          Keyed by flow so switching tables loads that table's own
          settings; Flow tables never touch the Sheets sync system.
          Hidden in the All combined view (row actions use the
          originating flow). */}
      {!isAllMetaLeads && flowId ? (
        <TableAssignmentDialog
          key={`assign-${flowId}`}
          flowId={flowId}
          flowName={flowDisplayName(activeFlowName)}
          tableKind={payload?.meta?.kind}
          open={assignmentDialogOpen}
          onOpenChange={setAssignmentDialogOpen}
          viewMode={assignmentViewMode}
        />
      ) : null}

      {/* Per-table Travel CRM defaults (Meta tables AND Flow tables).
          Controlled from the Workspace actions menu with separate
          view and edit entries. Hidden in All view. */}
      {!isAllMetaLeads && flowId ? (
        <TravelCrmSettings
          key={`travel-${flowId}`}
          flowId={flowId}
          flowName={flowDisplayName(activeFlowName)}
          open={travelDialogOpen}
          onOpenChange={setTravelDialogOpen}
          viewMode={travelViewMode}
        />
      ) : null}

      <Sheet
        open={selected !== null && !isMobile}
        onOpenChange={(v) => !v && setSelected(null)}
      >
        <SheetContent side="right" className="w-full sm:max-w-md">
          {selected && (
            <>
              <SheetHeader>
                <SheetTitle>{selected.name ?? 'Run'}</SheetTitle>
                <SheetDescription>
                  {'originTableName' in selected &&
                  (selected as unknown as { originTableName?: string })
                    .originTableName
                    ? (selected as unknown as { originTableName: string })
                        .originTableName
                    : (activeFlowName ?? 'Flow run')}{' '}
                  · started {formatDateTime(selected.startedAt)}
                </SheetDescription>
              </SheetHeader>
              <div className="mt-4 space-y-4 overflow-y-auto px-5 pb-6">
                {/* All Meta Leads rows skip the Flow-table metadata section
                    (same as Meta tables): name, table, answers and below
                    stay. Flow Tables keep the section untouched. */}
                {isMetaTable ? null : (
                  <>
                    <div className="flex items-center gap-2">
                      <StatusBadge
                        status={
                          (selected as FlowTableRow).status ?? 'completed'
                        }
                      />
                    </div>
                    <dl className="space-y-2 text-sm">
                      <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">Phone</dt>
                        <dd className="text-foreground font-medium">
                          {selected.phone ?? '—'}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">
                          Submission time
                        </dt>
                        <dd className="text-foreground tabular-nums">
                          {formatDateTime(selected.startedAt)}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">Completed at</dt>
                        <dd className="text-foreground tabular-nums">
                          {formatDateTime(
                            (selected as FlowTableRow).completedAt ?? null
                          )}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">Flow run ID</dt>
                        <dd className="text-foreground max-w-48 truncate font-mono text-xs">
                          {selected.runId}
                        </dd>
                      </div>
                    </dl>
                  </>
                )}
                {/* All-view Answers: single Form Answers list with each
                    answer's own original question (never truncated). */}
                {'formAnswers' in selected &&
                Array.isArray(
                  (selected as unknown as { formAnswers?: unknown }).formAnswers
                ) ? (
                  <div>
                    <h3 className="text-foreground text-sm font-semibold">
                      Answers
                    </h3>
                    <dl className="mt-2 space-y-2 text-sm">
                      {(
                        (
                          selected as unknown as {
                            formAnswers: AllMetaFormAnswer[];
                          }
                        ).formAnswers ?? []
                      ).map((a) => (
                        <div key={a.key} className="flex justify-between gap-4">
                          <dt className="text-muted-foreground max-w-[45%] shrink-0 break-words whitespace-normal">
                            {a.question}
                          </dt>
                          <dd className="text-foreground max-w-[55%] text-right break-words whitespace-normal">
                            {a.answer}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ) : (
                  <div>
                    <h3 className="text-foreground text-sm font-semibold">
                      Answers
                    </h3>
                    {payload && payload.columns.some((c) => !c.system) ? (
                      <dl className="mt-2 space-y-2 text-sm">
                        {(() => {
                          // Workspace display values (agent overrides win
                          // where present; originals otherwise).
                          // This branch renders individual tables only (All
                          // rows take the formAnswers branch above).
                          const flowRow = selected as FlowTableRow;
                          const display = resolveFlowAnswers(
                            flowRow.answers,
                            payload.flowOverrides?.[flowRow.runId]
                          );
                          return payload.columns
                            .filter((c) => !c.system)
                            .map((c) => (
                              <div
                                key={flowColumnRenderKey(c)}
                                className="flex justify-between gap-4"
                              >
                                <dt className="text-muted-foreground shrink-0">
                                  {resolveMetaHeaderDisplayLabel({
                                    // Meta Lead Ads tables only: show the
                                    // current custom header (same override
                                    // map as the table header, so sidebar
                                    // and header can never disagree).
                                    // Every Flow Table takes the
                                    // formatting path — labels render
                                    // exactly as before.
                                    flowKind: payload.meta.kind,
                                    column: c,
                                    labels: headerLabels,
                                    formatOriginal: formatColumnLabel,
                                  })}
                                </dt>
                                <dd className="text-foreground text-right break-words">
                                  {display[c.key] ?? '—'}
                                </dd>
                              </div>
                            ));
                        })()}
                      </dl>
                    ) : (
                      <p className="text-muted-foreground mt-1 text-sm">
                        No answers collected yet.
                      </p>
                    )}
                  </div>
                )}
                {selected.conversationId ? (
                  <Button
                    className="w-full"
                    render={
                      <Link href={`/inbox?c=${selected.conversationId}`} />
                    }
                  >
                    <Inbox className="mr-2 h-4 w-4" />
                    Open Conversation
                  </Button>
                ) : (
                  <Button disabled className="w-full">
                    <Inbox className="mr-2 h-4 w-4" />
                    No conversation linked
                  </Button>
                )}
                {selected.contactId ? (
                  // Keyed by contact: a fresh mount (fresh loading
                  // state) per lead, no setState-in-effect needed.
                  <LeadRecordings
                    key={selected.contactId}
                    contactId={selected.contactId}
                  />
                ) : (
                  <div>
                    <h3 className="text-foreground text-sm font-semibold">
                      Call Recordings
                    </h3>
                    <p className="text-muted-foreground mt-1 text-sm">
                      No contact linked to this run.
                    </p>
                  </div>
                )}
                {(() => {
                  const originFlowId =
                    'originFlowId' in selected &&
                    typeof (selected as unknown as { originFlowId?: string })
                      .originFlowId === 'string'
                      ? (selected as unknown as { originFlowId: string })
                          .originFlowId
                      : flowId;
                  if (originFlowId === null) return null;
                  return (
                    <TravelCrmAction
                      key={selected.runId}
                      flowId={originFlowId}
                      runId={selected.runId}
                      onWorkspaceSynced={handleTravelCrmSynced}
                    />
                  );
                })()}
                {/* Meta CRM delivery status (Meta tables only): quality
                    statuses submit only after the exact-payload dialog
                    is confirmed — this section reports delivery (never
                    the payload UI).
                    Flow Tables never see it. Keyed by run + save bump
                    so a fresh mount (fresh preview) follows every
                    status save; the preview otherwise survives refresh
                    by server re-assembly. All-view rows use their
                    originating flow. */}
                {(() => {
                  const originFlowId =
                    'originFlowId' in selected &&
                    typeof (selected as unknown as { originFlowId?: string })
                      .originFlowId === 'string'
                      ? (selected as unknown as { originFlowId: string })
                          .originFlowId
                      : flowId;
                  if (!isMetaTable || originFlowId === null) return null;
                  return (
                    <MetaCrmSendSection
                      key={`${selected.runId}:${crmPreviewBump}`}
                      flowId={originFlowId}
                      runId={selected.runId}
                      refreshToken={crmPreviewBump}
                    />
                  );
                })()}
                {/* Meta-only provenance footer: stored submission
                    metadata not already visible elsewhere. Renders
                    AFTER Call Recordings + Create in Travel CRM, at
                    the absolute bottom of the drawer. Missing values
                    produce no rows; a lead with no stored metadata
                    renders no section at all. No new table columns. */}
                {isMetaTable && selected.metaDetails
                  ? (() => {
                      const d = selected.metaDetails as {
                        metaLeadId?: string | null;
                        formId?: string | null;
                        adId?: string | null;
                        adName?: string | null;
                        campaignName?: string | null;
                        isOrganic?: boolean | null;
                        metaCreatedTime?: string | null;
                        phoneNumberVerified?: string | null;
                      };
                      const rows: Array<{
                        label: string;
                        value: string;
                        mono?: boolean;
                      }> = [];
                      const verified = formatMetaYesNo(d.phoneNumberVerified);
                      if (verified)
                        rows.push({
                          label: 'Phone Number Verified',
                          value: verified,
                        });
                      if (d.metaLeadId?.trim())
                        rows.push({
                          label: 'Meta Lead ID',
                          value: d.metaLeadId.trim(),
                          mono: true,
                        });
                      if (d.formId?.trim())
                        rows.push({
                          label: 'Form ID',
                          value: d.formId.trim(),
                          mono: true,
                        });
                      if (d.adId?.trim())
                        rows.push({
                          label: 'Ad ID',
                          value: d.adId.trim(),
                          mono: true,
                        });
                      if (d.adName?.trim())
                        rows.push({ label: 'Ad Name', value: d.adName.trim() });
                      if (d.campaignName?.trim())
                        rows.push({
                          label: 'Campaign Name',
                          value: d.campaignName.trim(),
                        });
                      if (typeof d.isOrganic === 'boolean')
                        rows.push({
                          label: 'Organic Lead',
                          value: d.isOrganic ? 'Yes' : 'No',
                        });
                      if (
                        d.metaCreatedTime?.trim() &&
                        !Number.isNaN(Date.parse(d.metaCreatedTime.trim()))
                      )
                        rows.push({
                          label: 'Meta Lead Created At',
                          value: formatDateTime(d.metaCreatedTime.trim()),
                        });
                      if (rows.length === 0) return null;
                      return (
                        <div className="border-border border-t pt-4">
                          <h3 className="text-foreground text-sm font-semibold">
                            Additional Meta Details
                          </h3>
                          <dl className="mt-2 space-y-2 text-sm">
                            {rows.map((r) => (
                              <div
                                key={r.label}
                                className="flex justify-between gap-4"
                              >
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
                      );
                    })()
                  : null}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      {/* Mobile-only lead bottom sheet. The desktop drawer above is
          gated off on mobile; both read the same `selected` record so
          opening, closing, and realtime selection updates stay in
          sync across viewports. */}
      {isMobile ? (
        <WorkspaceMobileSheet
          detail={mobileDetail}
          open={selected !== null}
          onClose={() => {
            pendingNavRef.current = null;
            setNavLoading(false);
            setSelected(null);
          }}
          members={teamMembers}
          crmAllowedFlowIds={crmAllowedFlowIds}
          onPrevNavigate={canGoPrevLead ? () => goToAdjacentLead('prev') : null}
          onNextNavigate={canGoNextLead ? () => goToAdjacentLead('next') : null}
          navBusy={navLoading}
        />
      ) : null}

      {/* Meta-only single Schedule Follow-up modal: opened
          directly by clicking the follow-up cell (no inline
          picker, no second dialog). Flow Tables never set this
          state. All-view rows use their originating flowId. */}
      {scheduleModal !== null &&
        (scheduleModal.originFlowId ?? flowId) !== null && (
          <ScheduleFollowupDialog
            open={scheduleModal !== null}
            onOpenChange={(v) => {
              if (!v) setScheduleModal(null);
            }}
            flowId={(scheduleModal.originFlowId ?? flowId) as string}
            runId={scheduleModal.runId}
            fieldId={scheduleModal.fieldId}
            leadName={scheduleModal.name}
            leadPhone={scheduleModal.phone}
            initialValue={scheduleModal.initialValue}
            onSaved={reloadTable}
          />
        )}
      </>)}
    </div>
  );
}
