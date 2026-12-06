import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Top horizontal scrollbar regression: identical contract for
// individual Workspace tables (Meta + Flow) and the combined
// All Meta Leads view.

const root = process.cwd();
const pageSrc = readFileSync(
  `${root}/src/app/(dashboard)/workspace/page.tsx`,
  'utf8'
);
const allSrc = readFileSync(
  `${root}/src/components/workspace/all-meta-leads-view.tsx`,
  'utf8'
);
const syncSrc = readFileSync(
  `${root}/src/components/workspace/table-scrollbars.tsx`,
  'utf8'
);

describe('top scrollbar placement', () => {
  it('individual table renders top above viewport and bottom below it', () => {
    const top = pageSrc.indexOf('label="Top table scrollbar"');
    const viewport = pageSrc.indexOf('workspace-table-viewport');
    const bottom = pageSrc.indexOf('label="Bottom table scrollbar"');
    expect(top).toBeGreaterThan(-1);
    expect(viewport).toBeGreaterThan(top);
    expect(bottom).toBeGreaterThan(viewport);
  });

  it('all-meta view renders the same top/bottom pair', () => {
    const top = allSrc.indexOf('label="Top table scrollbar"');
    const viewport = allSrc.indexOf('workspace-table-viewport');
    const bottom = allSrc.indexOf('label="Bottom table scrollbar"');
    expect(top).toBeGreaterThan(-1);
    expect(viewport).toBeGreaterThan(top);
    expect(bottom).toBeGreaterThan(viewport);
  });

  it('top sits in its own card row outside the vertical scroll flow', () => {
    for (const src of [pageSrc, allSrc]) {
      const top = src.indexOf('label="Top table scrollbar"');
      const block = src.slice(Math.max(0, top - 400), top);
      expect(block).toContain('border-b');
      // Top is not sticky and never inside the row flow.
      expect(src).not.toContain('label="Top table scrollbar" sticky');
    }
  });
});

describe('synchronization without loops or re-renders', () => {
  it('both strips share the scroller, table, and content key', () => {
    for (const src of [pageSrc, allSrc]) {
      expect(src).toContain('getScroller={getScroller}');
      expect(src).toContain('getTable={getTable}');
      expect(src).toContain('contentKey={tableKey}');
    }
    // Scroll repaints from cache; resize/content re-measures.
    expect(syncSrc).toContain("addEventListener('scroll', paintThumb");
    expect(syncSrc).toContain('thumb.style.transform');
    expect(syncSrc).toContain('geomRef');
  });

  it('scroll position never touches React state', () => {
    // Scope to the strip component only (the same file also hosts
    // unrelated hooks that legitimately use state).
    const start = syncSrc.indexOf('export function TableHScrollbar');
    const end = syncSrc.indexOf('export function useTableFreezeMetrics');
    const strip = syncSrc.slice(start, end > start ? end : undefined);
    expect(strip).not.toContain('setThumb');
    expect(strip).not.toContain('setScrollLeft');
    expect(strip).not.toContain('useState');
    // Hide toggle is a display mutation only.
    expect(strip).toContain('style.display');
  });

  it('matches bottom styling and supports light/dark via tokens', () => {
    // Same track/thumb classes and wrapper padding for both strips.
    expect(syncSrc).toContain('bg-neutral-400');
    expect(syncSrc).toContain('dark:bg-neutral-500');
    expect(syncSrc).toContain('bg-muted');
    for (const src of [pageSrc, allSrc]) {
      const tops = src.split('label="Top table scrollbar"').length - 1;
      expect(tops).toBe(1);
      expect(src).toContain('className="px-2 py-1"');
    }
  });

  it('top hides only when no overflow; bottom always shows', () => {
    expect(syncSrc).toContain('hideWhenNoOverflow');
    for (const src of [pageSrc, allSrc]) {
      // Exactly one hideWhenNoOverflow (the top strip).
      const hides = src.split('hideWhenNoOverflow').length - 1;
      expect(hides).toBe(1);
      const topIdx = src.indexOf('label="Top table scrollbar"');
      const hideIdx = src.indexOf('hideWhenNoOverflow');
      // They belong to the same JSX element (within ~300 chars).
      expect(Math.abs(hideIdx - topIdx)).toBeLessThan(300);
    }
  });
});

describe('no scope creep', () => {
  it('does not change backend, schema, or table behaviour', () => {
    expect(pageSrc).not.toMatch(/overflow-x-(auto|scroll)/);
    for (const src of [pageSrc, allSrc]) {
      expect(src).toContain('overflow-x-hidden');
      expect(src).toContain('overflow-y-auto');
      expect(src).toContain('<WorkspacePagination');
    }
  });
});
