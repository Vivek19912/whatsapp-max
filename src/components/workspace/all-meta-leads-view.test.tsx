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
});
