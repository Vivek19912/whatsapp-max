'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { AssigneeMember } from '@/lib/flows/workspace-assignee';
import { assigneeDisplayName } from '@/lib/flows/workspace-assignee';
import { CALL_STATUS_OPTIONS } from '@/lib/flows/workspace-defaults';
import {
  EXPORT_DATE_PRESETS,
  EXPORT_DATE_PRESET_LABELS,
  isExportDatePreset,
  resolveExportDateRange,
  type ExportDatePreset,
} from '@/lib/meta-leads-export/date-presets';
import {
  formatFormCountsSuffix,
  normalizeFormCountsResponse,
  type FormLeadCounts,
} from '@/lib/meta-leads-export/form-counts';
import {
  applyGroupMaster,
  deselectAllColumns,
  orderedSelectedKeys,
  selectAllColumns,
  toggleColumnKey,
  type ExportColumnGroup,
  type SelectableExportColumn,
} from '@/lib/meta-leads-export/column-selection';
import { MetaExportColumnsStep } from './meta-export-columns-step';

interface MetaExportForm {
  flowId: string;
  tableName: string;
}

interface MetaExportDialogProps {
  tableId: string | null;
  tableName: string;
  isAllView: boolean;
  forms: MetaExportForm[];
  teamMembers: AssigneeMember[];
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function MetaExportDialog(
  props: MetaExportDialogProps & {
    open: boolean;
    onOpenChange: (v: boolean) => void;
  }
) {
  const { tableId, isAllView, forms, teamMembers, open, onOpenChange } = props;
  const [preset, setPreset] = useState<ExportDatePreset>('last30');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [formFilter, setFormFilter] = useState<string>('__all');
  const [assignee, setAssignee] = useState<string>('all');
  const [callStatus, setCallStatus] = useState<string>('__all');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [columns, setColumns] = useState<
    readonly SelectableExportColumn[] | null
  >(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<
    Record<ExportColumnGroup, boolean>
  >({ basic: true, management: true });
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadingColumns, setLoadingColumns] = useState(false);
  // Step-1 form counts (All view only): server-computed per-form
  // totals + matching counts. Null = not loaded yet (bare names
  // render until the first fetch resolves).
  const [formCounts, setFormCounts] = useState<Record<
    string,
    FormLeadCounts
  > | null>(null);
  const [allCounts, setAllCounts] = useState<FormLeadCounts | null>(null);
  // Batched roster fallback for a selected assignee missing from
  // the page's teamMembers (removed teammate / stale roster): one
  // account-scoped GET /api/account/members lookup per unknown id,
  // cached for the dialog session. A null name means looked up but
  // not found (renders "Unknown Agent", never the raw UUID).
  const [rosterLookup, setRosterLookup] = useState<Record<
    string,
    string | null
  > | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormFilter('__all');
    setAssignee('all');
    setCallStatus('__all');
    setPreset('last30');
    setCustomFrom('');
    setCustomTo('');
    setStep(1);
    setColumns(null);
    setSelected(new Set());
    setExpandedGroups({ basic: true, management: true });
    setLoadedScope(null);
    setLoadingColumns(false);
    setFormCounts(null);
    setAllCounts(null);
    setRosterLookup(null);
  }, [open, tableId]);

  // Stable key for the visible form set (the parent builds `forms`
  // inline, so the array identity changes every render — the raw
  // array must not be an effect dependency).
  const formIdsKey = forms.map((f) => f.flowId).join('|');

  // Step-1 form counts for the All-view dropdown: total leads per
  // form (Submission Time + Assignment ignored) alongside matching
  // leads (both respected). Refreshes whenever either filter
  // changes; skipped while a custom range is incomplete. Counts
  // never gate the export and never leave this dialog.
  useEffect(() => {
    if (!open || !isAllView || !tableId || step !== 1) return;
    let range: { from: string | null; to: string | null };
    try {
      const resolved = resolveExportDateRange(preset, {
        from: customFrom || null,
        to: customTo || null,
      });
      range = { from: resolved?.from ?? null, to: resolved?.to ?? null };
    } catch {
      return;
    }
    // Clear stale counts the moment filters change: options fall
    // back to bare names until the fresh fetch resolves, so a slow
    // or failed request can never leave wrong numbers on screen.
    // (Totals are refetched too — they are cheap aggregates.)
    setFormCounts(null);
    setAllCounts(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      (async () => {
        try {
          const qs = new URLSearchParams({ tableId });
          if (range.from && range.to) {
            qs.set('dateFrom', range.from);
            qs.set('dateTo', range.to);
          }
          if (assignee && assignee !== 'all') qs.set('assignee', assignee);
          if (callStatus !== '__all') qs.set('callStatus', callStatus);
          qs.set('counts', '1');
          const res = await fetch(
            `/api/workspace/meta-export?${qs.toString()}`
          );
          if (!res.ok || cancelled) return;
          const data = await res.json().catch(() => null);
          if (cancelled) return;
          const normalized = normalizeFormCountsResponse(data);
          setFormCounts(normalized.byFlowId);
          setAllCounts(normalized.all);
        } catch {
          // Keep the last counts (or bare names) on failure.
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    open,
    isAllView,
    tableId,
    step,
    preset,
    customFrom,
    customTo,
    assignee,
    callStatus,
    formIdsKey,
  ]);

  // Resolve a selected assignee id that is absent from teamMembers
  // (removed teammate / stale roster) with one batched, RLS-scoped
  // roster read — the same GET /api/account/members source the
  // page uses. Skipped for the sentinels, for roster hits, and for
  // ids already looked up. The UUID stays the internal value; only
  // the displayed name comes from the lookup.
  useEffect(() => {
    if (!open) return;
    if (assignee === 'all' || assignee === 'unassigned') return;
    if (teamMembers.some((m) => m.user_id === assignee)) return;
    if (rosterLookup && assignee in rosterLookup) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/account/members', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json().catch(() => null)) as {
          members?: Array<{ user_id?: unknown; full_name?: unknown }>;
        } | null;
        const found = Array.isArray(data?.members)
          ? data.members.find((m) => m?.user_id === assignee)
          : undefined;
        if (cancelled) return;
        const name =
          typeof found?.full_name === 'string' ? found.full_name : null;
        setRosterLookup((prev) => ({ ...(prev ?? {}), [assignee]: name }));
      } catch {
        if (!cancelled)
          setRosterLookup((prev) => ({ ...(prev ?? {}), [assignee]: null }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, assignee, teamMembers, rosterLookup]);

  const canExport = useMemo(() => {
    if (!tableId) return false;
    if (preset === 'custom' && (!customFrom || !customTo)) return false;
    return !busy && !loadingColumns;
  }, [tableId, preset, customFrom, customTo, busy, loadingColumns]);

  const clearAll = useCallback(() => {
    setPreset('last30');
    setCustomFrom('');
    setCustomTo('');
    setFormFilter('__all');
    setAssignee('all');
    setCallStatus('__all');
  }, []);

  // Step-2 scope: the selected form (All view) or the single table.
  // Changing it invalidates the loaded column list.
  const columnScopeKey = useMemo(() => {
    if (!tableId) return null;
    if (isAllView && formFilter !== '__all') return `${tableId}|${formFilter}`;
    return `${tableId}|`;
  }, [tableId, isAllView, formFilter]);

  const resolveFilterRange = useCallback(() => {
    if (!isExportDatePreset(preset)) {
      toast.error('Choose a valid date range.');
      return null;
    }
    try {
      const range = resolveExportDateRange(preset, {
        from: customFrom || null,
        to: customTo || null,
      });
      return { from: range?.from ?? null, to: range?.to ?? null };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Invalid date range.');
      return null;
    }
  }, [preset, customFrom, customTo]);

  const buildFilterParams = useCallback(
    (dateFrom: string | null, dateTo: string | null) => {
      const qs = new URLSearchParams({ tableId: tableId ?? '' });
      if (isAllView && formFilter !== '__all') qs.set('formId', formFilter);
      if (dateFrom && dateTo) {
        qs.set('dateFrom', dateFrom);
        qs.set('dateTo', dateTo);
      }
      if (assignee && assignee !== 'all') qs.set('assignee', assignee);
      if (callStatus !== '__all') qs.set('callStatus', callStatus);
      return qs;
    },
    [tableId, isAllView, formFilter, assignee, callStatus]
  );

  const handleNext = useCallback(async () => {
    if (!tableId || !columnScopeKey) return;
    const range = resolveFilterRange();
    if (!range) return;
    // Returning from Step 2 reuses the loaded columns (filters and
    // selection preserved) unless the table/form scope changed.
    if (columns && loadedScope === columnScopeKey) {
      setStep(2);
      return;
    }
    setLoadingColumns(true);
    try {
      const qs = buildFilterParams(range.from, range.to);
      qs.set('columns', '1');
      const res = await fetch(`/api/workspace/meta-export?${qs.toString()}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(
          (data as { error?: string } | null)?.error ??
            `Could not load columns (${res.status}).`
        );
      }
      const data = (await res.json().catch(() => null)) as {
        columns?: Array<{ key?: unknown; header?: unknown; group?: unknown }>;
      } | null;
      const list: SelectableExportColumn[] = Array.isArray(data?.columns)
        ? data.columns.flatMap((c) => {
            if (typeof c?.key !== 'string' || c.key === '') return [];
            return [
              {
                key: c.key,
                header:
                  typeof c.header === 'string' && c.header !== ''
                    ? c.header
                    : c.key,
                group: c.group === 'management' ? 'management' : 'basic',
              } as const,
            ];
          })
        : [];
      setColumns(list);
      setSelected(selectAllColumns(list));
      setLoadedScope(columnScopeKey);
      setStep(2);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not load columns.'
      );
    } finally {
      setLoadingColumns(false);
    }
  }, [
    tableId,
    columnScopeKey,
    columns,
    loadedScope,
    resolveFilterRange,
    buildFilterParams,
  ]);

  const handleBack = useCallback(() => {
    setStep(1);
  }, []);

  const handleToggleColumn = useCallback((key: string) => {
    setSelected((prev) => toggleColumnKey(prev, key));
  }, []);

  const handleToggleGroup = useCallback(
    (group: ExportColumnGroup) => {
      setSelected((prev) => {
        if (!columns) return prev;
        const keys = columns.filter((c) => c.group === group).map((c) => c.key);
        return applyGroupMaster(prev, keys);
      });
    },
    [columns]
  );

  const handleSelectAll = useCallback(() => {
    if (!columns) return;
    setSelected(selectAllColumns(columns));
  }, [columns]);

  const handleDeselectAll = useCallback(() => {
    setSelected(deselectAllColumns());
  }, []);

  const handleToggleExpanded = useCallback((group: ExportColumnGroup) => {
    setExpandedGroups((prev) => ({ ...prev, [group]: !prev[group] }));
  }, []);

  const handleExport = useCallback(async () => {
    if (!tableId || !columns) return;
    const ordered = orderedSelectedKeys(columns, selected);
    if (ordered.length === 0) {
      toast.error('Select at least one column to include in the Excel file.');
      return;
    }
    const range = resolveFilterRange();
    if (!range) return;
    const { from: dateFrom, to: dateTo } = range;
    setBusy(true);
    try {
      const qs = buildFilterParams(dateFrom, dateTo);
      for (const key of ordered) qs.append('col', key);
      const res = await fetch(`/api/workspace/meta-export?${qs.toString()}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(
          (data as { error?: string } | null)?.error ??
            `Export failed (${res.status}).`
        );
      }
      const blob = await res.blob();
      const dispo = res.headers.get('Content-Disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(dispo);
      const filename = match?.[1] ?? 'Meta_Leads.xlsx';
      downloadBlob(blob, filename);
      toast.success(`Excel downloaded — ${filename}`);
      const unresolved = res.headers.get('X-Export-Unresolved-Assignees');
      if (unresolved) {
        toast.warning(
          `${unresolved} assigned lead(s) reference team members no longer on the roster — shown as Unknown.`
        );
      }
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setBusy(false);
    }
  }, [
    tableId,
    columns,
    selected,
    resolveFilterRange,
    buildFilterParams,
    onOpenChange,
  ]);

  // Step-1 dropdown labels. The internal `__all` value is never
  // rendered; the trigger and the first option always read
  // "All Forms" with the combined counts once loaded.
  const allFormsLabel = `All Forms${formatFormCountsSuffix(allCounts)}`;
  const selectedForm = forms.find((f) => f.flowId === formFilter);
  const formTriggerLabel =
    formFilter === '__all' || !selectedForm
      ? allFormsLabel
      : `${selectedForm.tableName}${formatFormCountsSuffix(formCounts?.[formFilter])}`;
  // Submission Time and Assignment triggers likewise render
  // human-readable labels, never raw enum values (`last30`,
  // `all`, member ids). The menus already list labels; the closed
  // trigger must agree with them. A selected id missing from the
  // page roster resolves via the batched lookup below; ids that
  // resolve to nobody render as "Unknown Agent", never the UUID.
  const dateTriggerLabel = EXPORT_DATE_PRESET_LABELS[preset] ?? preset;
  const assigneeMember: AssigneeMember | undefined =
    teamMembers.find((m) => m.user_id === assignee) ??
    (rosterLookup && assignee in rosterLookup
      ? { user_id: assignee, full_name: rosterLookup[assignee] }
      : undefined);
  const assigneeTriggerLabel =
    assignee === 'all'
      ? 'All Salesperson'
      : assignee === 'unassigned'
        ? 'Unassigned'
        : assigneeMember
          ? assigneeDisplayName(assigneeMember)
          : 'Unknown Agent';
  // Call Status trigger mirrors the Assignment pattern: the closed
  // trigger renders the human-readable label, never the raw value.
  const callStatusTriggerLabel =
    callStatus === '__all' ? 'All Call Statuses' : callStatus;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={
          step === 2
            ? 'max-h-[90vh] overflow-y-auto sm:max-w-3xl'
            : 'max-h-[90vh] overflow-y-auto sm:max-w-lg'
        }
        aria-label="Export Excel"
      >
        <DialogHeader>
          <DialogTitle>Export Excel</DialogTitle>
        </DialogHeader>

        {step === 1 ? (
          <>
            <div className="grid gap-4 py-2">
              <div className="grid gap-2">
                <Label htmlFor="meta-export-date">Submission Time</Label>
                <Select
                  value={preset}
                  onValueChange={(v: string | null) => {
                    if (isExportDatePreset(v)) setPreset(v);
                  }}
                >
                  <SelectTrigger id="meta-export-date" className="h-9">
                    <SelectValue placeholder="Date range">
                      {dateTriggerLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {EXPORT_DATE_PRESETS.map((p) => (
                      <SelectItem key={p} value={p}>
                        {EXPORT_DATE_PRESET_LABELS[p]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {preset === 'custom' ? (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1">
                      <Label htmlFor="meta-export-from">From</Label>
                      <Input
                        id="meta-export-from"
                        type="date"
                        value={customFrom}
                        onChange={(e) => setCustomFrom(e.target.value)}
                      />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="meta-export-to">To</Label>
                      <Input
                        id="meta-export-to"
                        type="date"
                        value={customTo}
                        onChange={(e) => setCustomTo(e.target.value)}
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              {isAllView ? (
                <div className="grid gap-2">
                  <Label htmlFor="meta-export-form">Form</Label>
                  <Select
                    value={formFilter}
                    onValueChange={(v: string | null) => {
                      if (typeof v === 'string') setFormFilter(v);
                    }}
                  >
                    <SelectTrigger id="meta-export-form" className="h-9">
                      <SelectValue placeholder="All forms">
                        {formTriggerLabel}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent
                      className="max-w-[calc(100vw-2rem)]"
                      style={{
                        // Size to the longest form name instead of the
                        // trigger: never narrower than the trigger, never
                        // wider than the viewport. Inline style wins over
                        // the base `w-(--anchor-width)` class
                        // deterministically.
                        width: 'max-content',
                        minWidth: 'var(--anchor-width)',
                        maxWidth: 'calc(100vw - 2rem)',
                      }}
                    >
                      <SelectItem value="__all">{allFormsLabel}</SelectItem>
                      {/* While counts load, list every form bare; once
                        loaded, only forms the server returned (Total
                        Leads > 0 — never filtered by matching). */}
                      {(formCounts === null
                        ? forms
                        : forms.filter((f) => f.flowId in formCounts)
                      ).map((f) => (
                        <SelectItem
                          key={f.flowId}
                          value={f.flowId}
                          title={`${f.tableName}${formatFormCountsSuffix(formCounts?.[f.flowId])}`}
                          className="[&>span]:min-w-0 [&>span]:shrink [&>span]:break-words [&>span]:whitespace-normal"
                        >
                          {`${f.tableName}${formatFormCountsSuffix(formCounts?.[f.flowId])}`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-muted-foreground text-xs">
                    Total leads shows all leads in the selected form. Will be
                    exported shows how many leads match your selected filters.
                  </p>
                </div>
              ) : null}

              <div className="grid gap-2">
                <Label htmlFor="meta-export-assignee">Assignment</Label>
                <Select
                  value={assignee}
                  onValueChange={(v: string | null) => {
                    if (typeof v === 'string') setAssignee(v);
                  }}
                >
                  <SelectTrigger id="meta-export-assignee" className="h-9">
                    <SelectValue placeholder="All salesperson">
                      {assigneeTriggerLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Salesperson</SelectItem>
                    <SelectItem value="unassigned">Unassigned</SelectItem>
                    {teamMembers.map((m) => (
                      <SelectItem key={m.user_id} value={m.user_id}>
                        {assigneeDisplayName(m)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="meta-export-call-status">Call Status</Label>
                <Select
                  value={callStatus}
                  onValueChange={(v: string | null) => {
                    if (typeof v === 'string') setCallStatus(v);
                  }}
                >
                  <SelectTrigger id="meta-export-call-status" className="h-9">
                    <SelectValue placeholder="All call statuses">
                      {callStatusTriggerLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all">All Call Statuses</SelectItem>
                    {CALL_STATUS_OPTIONS.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={clearAll}
                disabled={busy || loadingColumns}
              >
                Clear All
              </Button>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                  disabled={busy || loadingColumns}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleNext}
                  disabled={!canExport || loadingColumns}
                >
                  {loadingColumns ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <ArrowRight className="h-4 w-4" aria-hidden />
                  )}
                  {loadingColumns ? 'Loading columns…' : 'Next: Select Columns'}
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : columns ? (
          <MetaExportColumnsStep
            columns={columns}
            selected={selected}
            expanded={expandedGroups}
            onToggleExpanded={handleToggleExpanded}
            onToggleColumn={handleToggleColumn}
            onToggleGroup={handleToggleGroup}
            onSelectAll={handleSelectAll}
            onDeselectAll={handleDeselectAll}
            onBack={handleBack}
            onCancel={() => onOpenChange(false)}
            onDownload={handleExport}
            busy={busy}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
