import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(
  `${process.cwd()}/src/components/workspace/meta-export-dialog.tsx`,
  'utf8'
);

describe('meta-export dialog — two-step workflow wiring', () => {
  it('Step 1 shows only Submission Time, Form and Assignment; Search/Source/Campaign/Ad are gone', () => {
    for (const label of [
      'Submission Time',
      'meta-export-form',
      'meta-export-assignee',
    ]) {
      expect(src).toContain(label);
    }
    for (const removed of [
      'meta-export-search',
      'meta-export-source',
      'meta-export-campaign',
      'meta-export-ad',
      'Lead Source',
      'All Campaigns',
      'All Ads',
      "qs.set('search'",
      'setSearch',
    ]) {
      expect(src).not.toContain(removed);
    }
    expect(src).toContain('Clear All');
    expect(src).toContain('Next: Select Columns');
  });

  it('never renders the internal __all value; All Forms leads with counts', () => {
    // The old self-closing trigger rendered the raw select value
    // (`__all`) instead of a label — it must stay gone.
    expect(src).not.toContain('<SelectValue placeholder="All forms" />');
    expect(src).not.toContain('>__all<');
    expect(src).not.toContain('>{__all}<');
    // The trigger shows an explicit label, not the raw value.
    expect(src).toContain('{formTriggerLabel}');
    expect(src).toContain('All Forms${formatFormCountsSuffix(allCounts)}');
    // First option stays All Forms; every form shows both counts
    // (suffix text itself is asserted in form-counts.test.ts).
    expect(src).toContain('<SelectItem value="__all">{allFormsLabel}');
    expect(src).toContain('formatFormCountsSuffix(allCounts)');
    expect(src).toContain('formatFormCountsSuffix(formCounts?.[f.flowId])');
    expect(src).toContain('formatFormCountsSuffix(formCounts?.[formFilter])');
  });

  it('Submission Time and Assignment triggers show labels, never raw values', () => {
    // The closed triggers previously rendered the raw select values
    // (`last30`, `all`) while the open menus showed labels.
    expect(src).not.toContain('<SelectValue placeholder="Date range" />');
    expect(src).not.toContain('<SelectValue placeholder="All agents" />');
    expect(src).toContain('{dateTriggerLabel}');
    expect(src).toContain('{assigneeTriggerLabel}');
    expect(src).toContain('EXPORT_DATE_PRESET_LABELS[preset] ?? preset');
    expect(src).not.toContain('>last30<');
    // Assignment "all" option reads "All Salesperson"; the internal
    // value stays `all`.
    expect(src).toContain('All Salesperson');
    expect(src).toContain('<SelectItem value="all">All Salesperson');
  });

  it('Assignment shows agent names, never a UUID', () => {
    // Options render names; the trigger resolves the roster first
    // and falls back to one batched account/members read for ids
    // missing from it (removed teammate / stale roster).
    expect(src).toContain("fetch('/api/account/members'");
    expect(src).toContain('rosterLookup');
    expect(src).toContain('assignee in rosterLookup');
    // Unresolvable ids render a safe fallback, never the raw UUID.
    expect(src).toContain("'Unknown Agent'");
    // The UUID stays the internal value for filters and export.
    expect(src).toContain("qs.set('assignee', assignee)");
    expect(src).toContain('value={m.user_id}');
  });

  it('Form dropdown explains the counts in plain language', () => {
    expect(src).toContain('Total leads shows all leads in the selected form.');
    expect(src).toContain('Will be');
    expect(src).toContain(
      'exported shows how many leads match your selected filters.'
    );
  });

  it('hides zero-total forms once counts load; lists all while loading', () => {
    // While loading (formCounts null) every form renders bare;
    // once loaded, only server-returned flows (Total Leads > 0 —
    // never filtered by matching) render as options.
    expect(src).toContain('formCounts === null');
    expect(src).toContain('forms.filter((f) => f.flowId in formCounts)');
  });

  it('Step-1 counts refresh when Submission Time or Assignment changes', () => {
    expect(src).toContain("qs.set('counts', '1')");
    expect(src).toContain('normalizeFormCountsResponse');
    // The counts effect is keyed on the dialog filters (never on search).
    const fxStart = src.indexOf('setAllCounts(null);');
    const fxEnd = src.indexOf('const clearAll', fxStart);
    const fx = src.slice(fxStart, fxEnd);
    for (const dep of [
      'preset',
      'customFrom',
      'customTo',
      'assignee',
      'formIdsKey',
    ]) {
      expect(fx).toContain(dep);
    }
    expect(fx).not.toContain('search');
    expect(src).toContain('setFormCounts(normalized.byFlowId)');
    expect(src).toContain('setAllCounts(normalized.all)');
    // Stale counts are cleared the moment filters change (bare
    // names render until the fresh fetch resolves).
    expect(fx).toContain('setFormCounts(null)');
    expect(fx).toContain('setAllCounts(null)');
    // Counts never reach the export request.
    const buildStart = src.indexOf('const buildFilterParams');
    const buildEnd = src.indexOf('const handleNext');
    const build = src.slice(buildStart, buildEnd);
    expect(build).not.toContain('counts');
    expect(build).not.toContain('search');
  });

  it('Form dropdown menu sizes to long names and wraps instead of truncating', () => {
    // max-content width with the trigger as the floor, capped at the viewport.
    expect(src).toContain("width: 'max-content'");
    expect(src).toContain("minWidth: 'var(--anchor-width)'");
    expect(src).toContain('max-w-[calc(100vw-2rem)]');
    // Long form names wrap onto multiple lines; full name on hover.
    expect(src).toContain('[&>span]:whitespace-normal');
    expect(src).toContain('[&>span]:break-words');
    expect(src).toContain('title={`${f.tableName}');
  });

  it('Step 1 ends with Next (not Download); Download lives in Step 2', () => {
    expect(src).toContain('Next: Select Columns');
    // handleExport is wired exactly once: the Step 2 Download button.
    expect(src.match(/onClick=\{handleExport\}/g) ?? []).toHaveLength(0);
    expect(src.match(/onDownload=\{handleExport\}/g) ?? []).toHaveLength(1);
  });

  it('Next loads the column list for the selected table/form scope', () => {
    expect(src).toContain("qs.set('columns', '1')");
    expect(src).toContain('loadedScope');
    // Form scope is included for the All view.
    expect(src).toContain("qs.set('formId', formFilter)");
  });

  it('Back returns without resetting filters or the column selection', () => {
    const start = src.indexOf('const handleBack');
    const end = src.indexOf('const handleToggleColumn');
    const back = src.slice(start, end);
    expect(back).toContain('setStep(1)');
    expect(back).not.toContain('setSelected');
    expect(back).not.toContain('setColumns');
    expect(back).not.toContain('setPreset');
  });

  it('Step 2 renders the column-selection panel with dialog wiring', () => {
    expect(src).toContain('<MetaExportColumnsStep');
    expect(src).toContain('selected={selected}');
    expect(src).toContain('onDownload={handleExport}');
    expect(src).toContain('onBack={handleBack}');
    expect(src).toContain('onToggleGroup={handleToggleGroup}');
    expect(src).toContain('onToggleColumn={handleToggleColumn}');
    expect(src).toContain('onSelectAll={handleSelectAll}');
    expect(src).toContain('onDeselectAll={handleDeselectAll}');
  });

  it('download sends filters plus selected column keys in canonical order', () => {
    expect(src).toContain('orderedSelectedKeys(columns, selected)');
    expect(src).toContain("qs.append('col', key)");
    // Empty selection is blocked client-side before any request.
    expect(src).toContain('Select at least one column');
  });

  it('unavailable columns never reach the workbook request', () => {
    // handleExport only ever sends keys derived from the loaded list.
    expect(src).toContain('if (!tableId || !columns) return;');
  });

  it('dialog widens for Step 2 and resets on open', () => {
    expect(src).toContain('sm:max-w-3xl');
    expect(src).toContain('setStep(1)');
    expect(src).toContain('setSelected(new Set())');
  });

  it('Call Status filter defaults to All Call Statuses from the Workspace option set', () => {
    // Options come from the Workspace source of truth, not a
    // hardcoded list: the same constant the table column filter uses.
    expect(src).toContain("import { CALL_STATUS_OPTIONS }");
    expect(src).toContain('{CALL_STATUS_OPTIONS.map((s) => (');
    expect(src).toContain('<Label htmlFor="meta-export-call-status">Call Status</Label>');
    expect(src).toContain('id="meta-export-call-status"');
    expect(src).toContain('<SelectItem value="__all">All Call Statuses</SelectItem>');
    // Default selection + human-readable trigger, mirroring Assignment.
    expect(src).toContain("useState<string>('__all')");
    expect(src).toContain("{callStatusTriggerLabel}");
    expect(src).toContain("callStatus === '__all' ? 'All Call Statuses' : callStatus");
  });

  it('changing Call Status never resets the other filters; Clear All resets it', () => {
    // Separate state: selecting a status touches nothing else.
    const setCalls = src.match(/setCallStatus\(/g) ?? [];
    expect(setCalls.length).toBeGreaterThanOrEqual(3);
    // Reset on open + Clear All both restore the default.
    expect(src).toContain("setCallStatus('__all')");
    const clearStart = src.indexOf('const clearAll');
    const clearEnd = src.indexOf('const columnScopeKey', clearStart);
    const clear = src.slice(clearStart, clearEnd);
    expect(clear).toContain("setCallStatus('__all')");
    expect(clear).toContain("setPreset('last30')");
    expect(clear).toContain("setFormFilter('__all')");
    expect(clear).toContain("setAssignee('all')");
  });

  it('Call Status reaches the export request and the Step-1 counts', () => {
    // Export + columns requests carry the filter (omitted when All).
    expect(src).toContain("if (callStatus !== '__all') qs.set('callStatus', callStatus)");
    // Counts include it so "will be exported" reflects the filter.
    const fxStart = src.indexOf('setAllCounts(null);');
    const fxEnd = src.indexOf('const clearAll', fxStart);
    const fx = src.slice(fxStart, fxEnd);
    expect(fx).toContain('callStatus');
  });
});
