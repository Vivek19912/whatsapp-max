import { describe, expect, it } from 'vitest';

import {
  adjacentNavChoice,
  resolveAdjacentNav,
  resolveSwipeNav,
  SWIPE_DIRECTION_RATIO,
  SWIPE_MAX_DURATION_MS,
  SWIPE_MIN_DISTANCE_PX,
} from './workspace-mobile-navigation';

// ---------------------------------------------------------------------------
// Adjacent-lead resolution: same-page moves, cross-page turns, hard
// boundaries. Never wraps around.
// ---------------------------------------------------------------------------

describe('resolveAdjacentNav', () => {
  const page = (
    overrides: Partial<Parameters<typeof resolveAdjacentNav>[0]> = {}
  ) => ({
    index: 0,
    rowCount: 50,
    page: 0,
    pageSize: 50,
    total: 468,
    dir: 'next' as const,
    ...overrides,
  });

  it('moves within the loaded page', () => {
    expect(resolveAdjacentNav(page({ index: 4, dir: 'next' }))).toEqual({
      kind: 'same',
      offset: 1,
    });
    expect(resolveAdjacentNav(page({ index: 4, dir: 'prev' }))).toEqual({
      kind: 'same',
      offset: -1,
    });
  });

  it('turns the page at boundaries (lead 50 opens lead 51)', () => {
    // Last row of a full first page, more results beyond it.
    expect(
      resolveAdjacentNav(page({ index: 49, page: 0, total: 468, dir: 'next' }))
    ).toEqual({ kind: 'page', page: 1 });
    // First row of the second page goes back to page 0.
    expect(
      resolveAdjacentNav({
        index: 0,
        rowCount: 50,
        page: 1,
        pageSize: 50,
        total: 468,
        dir: 'prev',
      })
    ).toEqual({ kind: 'page', page: 0 });
  });

  it('stops at the first and last lead without wrapping', () => {
    // First lead overall: no previous.
    expect(
      resolveAdjacentNav(page({ index: 0, page: 0, dir: 'prev' }))
    ).toBeNull();
    // Last lead overall on a partial last page: no next.
    expect(
      resolveAdjacentNav({
        index: 17,
        rowCount: 18,
        page: 9,
        pageSize: 50,
        total: 468,
        dir: 'next',
      })
    ).toBeNull();
    // Last row of a full page that is also the final row: no next.
    expect(
      resolveAdjacentNav(page({ index: 49, page: 0, total: 50, dir: 'next' }))
    ).toBeNull();
  });

  it('handles single-row and unknown positions', () => {
    expect(
      resolveAdjacentNav(page({ index: 0, rowCount: 1, total: 1, dir: 'next' }))
    ).toBeNull();
    expect(
      resolveAdjacentNav(page({ index: 0, rowCount: 1, total: 1, dir: 'prev' }))
    ).toBeNull();
    expect(resolveAdjacentNav(page({ index: -1, dir: 'next' }))).toBeNull();
    expect(resolveAdjacentNav(page({ index: -1, dir: 'prev' }))).toBeNull();
  });

  it('works with other page sizes and partial pages', () => {
    // 25/page: last row of page 2 (of 60) turns forward.
    expect(
      resolveAdjacentNav({
        index: 24,
        rowCount: 25,
        page: 1,
        pageSize: 25,
        total: 60,
        dir: 'next',
      })
    ).toEqual({ kind: 'page', page: 2 });
    // Middle of a partial last page moves within it.
    expect(
      resolveAdjacentNav({
        index: 3,
        rowCount: 10,
        page: 2,
        pageSize: 25,
        total: 60,
        dir: 'prev',
      })
    ).toEqual({ kind: 'same', offset: -1 });
  });
});

describe('adjacentNavChoice', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ runId: `r${i}` }));
  const base = {
    page: 0,
    pageSize: 50,
    total: 468,
    dir: 'next' as const,
  };

  it('resolves same-page neighbours by run id', () => {
    expect(
      adjacentNavChoice({ rows: rows(50), selectedRunId: 'r10', ...base })
    ).toEqual({ runId: 'r11', page: null });
    expect(
      adjacentNavChoice({ rows: rows(50), selectedRunId: 'r10', ...base, dir: 'prev' })
    ).toEqual({ runId: 'r9', page: null });
  });

  it('resolves cross-page turns by page number', () => {
    expect(
      adjacentNavChoice({ rows: rows(50), selectedRunId: 'r49', ...base })
    ).toEqual({ runId: null, page: 1 });
    expect(
      adjacentNavChoice({
        rows: rows(50).map((r, i) => ({ runId: `p1-r${i}` })),
        selectedRunId: 'p1-r0',
        page: 1,
        pageSize: 50,
        total: 468,
        dir: 'prev',
      })
    ).toEqual({ runId: null, page: 0 });
  });

  it('returns empty choice at boundaries and for unknown selections', () => {
    const none = { runId: null, page: null };
    expect(
      adjacentNavChoice({ rows: rows(50), selectedRunId: 'r0', ...base, dir: 'prev' })
    ).toEqual(none);
    expect(
      adjacentNavChoice({ rows: rows(8), selectedRunId: 'r7', page: 9, pageSize: 50, total: 468, dir: 'next' })
    ).toEqual(none);
    expect(adjacentNavChoice({ rows: rows(50), selectedRunId: null, ...base })).toEqual(none);
    expect(
      adjacentNavChoice({ rows: rows(50), selectedRunId: 'ghost', ...base })
    ).toEqual(none);
    // Works for both All-view and per-table rows (shape is structural).
    expect(
      adjacentNavChoice({ rows: [{ runId: 'x' }], selectedRunId: 'x', page: 0, pageSize: 25, total: 1, dir: 'next' })
    ).toEqual(none);
  });
});

describe('resolveSwipeNav', () => {
  const gesture = (
    overrides: Partial<Parameters<typeof resolveSwipeNav>[0]> = {}
  ) => ({
    dx: 0,
    dy: 0,
    durationMs: 300,
    touchCount: 1,
    edgeStart: false,
    hasSelection: false,
    onEditable: false,
    ...overrides,
  });

  it('maps left swipes to next and right swipes to previous', () => {
    expect(resolveSwipeNav(gesture({ dx: -120 }))).toBe('next');
    expect(resolveSwipeNav(gesture({ dx: 120 }))).toBe('prev');
  });

  it('requires a minimum horizontal travel', () => {
    expect(
      resolveSwipeNav(gesture({ dx: -(SWIPE_MIN_DISTANCE_PX - 1) }))
    ).toBeNull();
    expect(resolveSwipeNav(gesture({ dx: SWIPE_MIN_DISTANCE_PX }))).toBe(
      'prev'
    );
    expect(
      resolveSwipeNav(gesture({ dx: -(SWIPE_MIN_DISTANCE_PX + 1) }))
    ).toBe('next');
  });

  it('ignores vertical-dominant movement (normal scrolling)', () => {
    // Mostly vertical: no navigation even with large travel.
    expect(resolveSwipeNav(gesture({ dx: -200, dy: 300 }))).toBeNull();
    expect(resolveSwipeNav(gesture({ dx: -90, dy: 80 }))).toBeNull();
    // Clearly horizontal with slight vertical drift: navigates.
    expect(
      resolveSwipeNav(gesture({ dx: -120, dy: 120 / SWIPE_DIRECTION_RATIO - 10 }))
    ).toBe('next');
  });

  it('ignores edge starts, selections, editable controls, and multi-touch', () => {
    const base = { dx: -150, dy: 0 };
    expect(resolveSwipeNav(gesture({ ...base, edgeStart: true }))).toBeNull();
    expect(resolveSwipeNav(gesture({ ...base, hasSelection: true }))).toBeNull();
    expect(resolveSwipeNav(gesture({ ...base, onEditable: true }))).toBeNull();
    expect(resolveSwipeNav(gesture({ ...base, touchCount: 2 }))).toBeNull();
  });

  it('ignores slow drags beyond the duration budget', () => {
    expect(
      resolveSwipeNav(gesture({ dx: -200, durationMs: SWIPE_MAX_DURATION_MS + 1 }))
    ).toBeNull();
    expect(
      resolveSwipeNav(gesture({ dx: -200, durationMs: SWIPE_MAX_DURATION_MS }))
    ).toBe('next');
  });
});
