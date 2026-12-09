'use client';

/**
 * Mobile Workspace lead-to-lead navigation — pure decision logic.
 *
 * The bottom sheet and the page shell stay thin: every branch here
 * is unit-tested, and the callers only wire the results to the
 * existing selection + pagination mechanisms (no new data paths,
 * no extra fetches beyond the normal page request).
 */

// ---------------------------------------------------------------------------
// Adjacent-lead resolution (list order = current filter/sort/page).
// ---------------------------------------------------------------------------

export type AdjacentNavTarget =
  /** Another row already loaded on the current page. */
  | { kind: 'same'; offset: 1 | -1 }
  /** A row on another page — the caller fetches it through the
      existing pagination mechanism, then selects its first/last row. */
  | { kind: 'page'; page: number }
  /** No neighbour (list boundary). Never wraps around. */
  | null;

export function resolveAdjacentNav(args: {
  /** Zero-based index of the current lead within the loaded page rows. */
  index: number;
  /** Rows loaded on the current page. */
  rowCount: number;
  /** Zero-based current page. */
  page: number;
  /** Rows per page. */
  pageSize: number;
  /** Total rows in the filtered/sorted result set. */
  total: number;
  dir: 'prev' | 'next';
}): AdjacentNavTarget {
  const { index, rowCount, page, pageSize, total, dir } = args;
  if (index < 0) return null;
  if (dir === 'next') {
    if (index + 1 < rowCount) return { kind: 'same', offset: 1 };
    // More result pages beyond this one — the next lead is the
    // first row of the following page (e.g. lead 50 → lead 51
    // with 50 rows per page).
    if ((page + 1) * pageSize < total) return { kind: 'page', page: page + 1 };
    return null;
  }
  if (index - 1 >= 0) return { kind: 'same', offset: -1 };
  if (page > 0) return { kind: 'page', page: page - 1 };
  return null;
}

// ---------------------------------------------------------------------------
// Swipe-gesture classification (horizontal swipe vs everything else).
// ---------------------------------------------------------------------------

export interface AdjacentChoice {
  /** Run id to select on the current page, when present. */
  runId: string | null;
  /** Page to fetch when the neighbour is off-page, when present. */
  page: number | null;
}

/**
 * Full neighbour resolution for one direction: same-page run id,
 * cross-page fetch target, or null at the boundary. Pure wrapper
 * over resolveAdjacentNav so callers never duplicate the lookup.
 */
export function adjacentNavChoice(args: {
  rows: ReadonlyArray<{ runId: string }>;
  selectedRunId: string | null;
  page: number;
  pageSize: number;
  total: number;
  dir: 'prev' | 'next';
}): AdjacentChoice {
  const { rows, selectedRunId, page, pageSize, total, dir } = args;
  if (selectedRunId === null) return { runId: null, page: null };
  const index = rows.findIndex((r) => r.runId === selectedRunId);
  const target = resolveAdjacentNav({
    index,
    rowCount: rows.length,
    page,
    pageSize,
    total,
    dir,
  });
  if (!target) return { runId: null, page: null };
  if (target.kind === 'same') {
    const row = rows[index + target.offset];
    return { runId: row ? row.runId : null, page: null };
  }
  return { runId: null, page: target.page };
}

export interface SwipeNavInput {
  /** Horizontal displacement in CSS px (end - start). */
  dx: number;
  /** Vertical displacement in CSS px (end - start). */
  dy: number;
  /** Gesture duration in ms (guards slow drags). */
  durationMs: number;
  /** Number of concurrent touches. */
  touchCount: number;
  /** True when the gesture started at a screen edge (system back zones). */
  edgeStart: boolean;
  /** True when text is currently selected. */
  hasSelection: boolean;
  /** True when the gesture started on an editable control. */
  onEditable: boolean;
}

/** Minimum horizontal travel that counts as a deliberate swipe. */
export const SWIPE_MIN_DISTANCE_PX = 64;

/** Horizontal must clearly dominate vertical (else it's a scroll). */
export const SWIPE_DIRECTION_RATIO = 1.4;

/** Slower gestures are treated as scrolling, not swipes. */
export const SWIPE_MAX_DURATION_MS = 1200;

/**
 * Classify one completed touch gesture. Returns the navigation
 * direction, or null when the gesture must not navigate (scroll,
 * tap, pinch, edge/system gesture, text selection, or a touch
 * that began on an input). Never calls preventDefault — native
 * scrolling and selection keep working untouched.
 */
export function resolveSwipeNav(
  input: SwipeNavInput
): 'prev' | 'next' | null {
  if (input.touchCount !== 1) return null;
  if (input.edgeStart || input.hasSelection || input.onEditable) return null;
  const ax = Math.abs(input.dx);
  const ay = Math.abs(input.dy);
  if (ax < SWIPE_MIN_DISTANCE_PX) return null;
  if (ax <= ay * SWIPE_DIRECTION_RATIO) return null;
  if (input.durationMs > SWIPE_MAX_DURATION_MS) return null;
  return input.dx < 0 ? 'next' : 'prev';
}
