import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(
  `${process.cwd()}/src/components/workspace/all-meta-leads-view.tsx`,
  'utf8'
);

describe('all-meta-leads table filter dropdown — full table names', () => {
  it('sizes the menu to the longest name, capped at the viewport', () => {
    expect(src).toContain("width: 'max-content'");
    expect(src).toContain("minWidth: 'var(--anchor-width)'");
    expect(src).toContain('max-w-[calc(100vw-2rem)]');
  });

  it('wraps long table names instead of truncating', () => {
    expect(src).toContain('[&>span]:whitespace-normal');
    expect(src).toContain('[&>span]:break-words');
    expect(src).toContain('title={t.tableName}');
  });

  it('keeps the compact trigger width unchanged', () => {
    expect(src).toContain('className="h-9 w-[200px] text-sm"');
  });

  it('keeps selection behavior unchanged', () => {
    expect(src).toContain('onTableFilter(v === SELECT_ALL_TABLES ? null : v)');
    expect(src).toContain('value={tableFilter ?? SELECT_ALL_TABLES}');
  });

  it('shows meaningful default labels instead of the raw all value', () => {
    // Closed triggers previously rendered the raw select value
    // (`all`); each trigger now renders an explicit label.
    expect(src).not.toContain('<SelectValue placeholder="All tables" />');
    expect(src).not.toContain('<SelectValue placeholder="All stages" />');
    expect(src).not.toContain('<SelectValue placeholder="All types" />');
    expect(src).toContain('{stageFilter[0] ?? \'All Stages\'}');
    expect(src).toContain('{typeFilter[0] ?? \'All Types\'}');
    // Table trigger shows the count when unfiltered, the table name
    // when a table is selected.
    expect(src).toContain('`All tables${tables.length > 0');
    expect(src).toContain('tables.find((t) => t.flowId === tableFilter)');
  });

  it('uses All Stages and All Types in the dropdown menus', () => {
    expect(src).toContain('<SelectItem value={SELECT_ALL_STAGES}>All Stages</SelectItem>');
    expect(src).toContain('<SelectItem value={SELECT_ALL_TYPES}>All Types</SelectItem>');
    // Internal values stay `all` (filtering + API params unchanged).
    expect(src).toContain("const SELECT_ALL_STAGES = 'all'");
    expect(src).toContain("const SELECT_ALL_TYPES = 'all'");
  });
});
