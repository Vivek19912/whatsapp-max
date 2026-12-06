'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';

type ScrollerGetter = () => HTMLElement | null;

/**
 * Shared horizontal-scroll infrastructure for the Workspace grid.
 *
 * One scroller owns the truth: the bordered
 * `.workspace-table-viewport` div itself. (The shadcn Table
 * primitive's inner container is neutralized to `visible` by
 * globals.css, precisely so a single scrollport serves the
 * table.) The single bottom thumb strip sits BELOW the vertical
 * viewport as a card-level sibling (never inside the row flow),
 * so it is always visible; trackpad swipes and Shift+wheel all
 * read/write THAT element, never a second scroll position, so
 * nothing can desynchronize. The viewport's own native
 * horizontal track never renders (overflow-x-hidden —
 * cross-browser, see globals.css), so the bottom thumb is the
 * only visible horizontal scrollbar.
 *
 * Scroll position itself never touches React state: the thumb
 * mutates its own DOM directly on scroll events (passive
 * listeners), so dragging or wheeling causes zero re-renders.
 * State only carries slow-changing geometry (frozen offsets,
 * viewport width).
 */

/** Grey thumb on a neutral track, shared by both strips. */
const TRACK_CLASS =
  'relative h-4 min-w-0 flex-1 cursor-pointer rounded-full bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring';
const THUMB_CLASS =
  'absolute top-0 left-0 h-4 rounded-full bg-neutral-400 hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400';

/**
 * Draggable + keyboard-operable horizontal scrollbar bound to the
 * table's own scroller. A viewport-width track with a proportional
 * thumb; drag, track-click, arrows/Home/End all drive the shared
 * scroller, and every scroll of that scroller repaints the thumb.
 * Rendered ONCE per table as the strip below the vertical
 * viewport (always visible, independent of row scroll position).
 */
export function TableHScrollbar({
  getScroller,
  getTable,
  contentKey,
  label,
  className,
  hideWhenNoOverflow,
}: {
  getScroller: ScrollerGetter;
  getTable: ScrollerGetter;
  /** Changes whenever rows/columns change, so metrics re-sync. */
  contentKey: string;
  label: string;
  className?: string;
  /**
   * When true, the whole strip hides (display:none) whenever the
   * table has no horizontal overflow. Used for the top scrollbar
   * only — the bottom strip keeps its legacy always-visible
   * behaviour. Direct DOM mutation only, never React state, so
   * showing/hiding causes no re-render.
   */
  hideWhenNoOverflow?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const thumbXRef = useRef(0);
  const dragRef = useRef<{
    startX: number;
    startScroll: number;
  } | null>(null);

  // Cached geometry — measured only on mount / resize / content
  // change (ResizeObserver + contentKey), NEVER on scroll. Reading
  // scrollWidth/clientWidth/track width on every scroll frame forces
  // a synchronous layout of the whole 25x18 sticky grid; with two
  // strips that is 6 forced layouts per frame and the classic
  // scroll-jank source. The scroll handler below reads only
  // scrollLeft (compositor-cheap) and reuses the cache.
  const geomRef = useRef({ max: 0, trackW: 0, thumbW: 0 });

  // Full measure: layout-forcing reads. Called from RO/contentKey
  // only. Returns false when nothing measurable yet.
  const measureGeom = useCallback(() => {
    const scroller = getScroller();
    const track = trackRef.current;
    if (!scroller || !track) return false;
    const max = scroller.scrollWidth - scroller.clientWidth;
    const trackW = track.clientWidth;
    if (trackW <= 0) return false;
    const minW = Math.max(40, Math.round(trackW * 0.12));
    const proportional = (trackW * scroller.clientWidth) / scroller.scrollWidth;
    const thumbW =
      max > 0 ? Math.min(trackW, Math.max(minW, proportional * 1.3)) : trackW;
    geomRef.current = { max, trackW, thumbW };
    return true;
  }, [getScroller]);

  // Repaint the thumb from cached geometry + live scrollLeft.
  // Called on scroll (passive). Direct DOM writes only — never React
  // state, so scrolling never re-renders. No layout-forcing reads
  // here besides scrollLeft. Hide state is owned by syncThumb (RO /
  // contentKey); scroll only respects the cache.
  const paintThumb = useCallback(() => {
    const scroller = getScroller();
    const thumb = thumbRef.current;
    if (!scroller || !thumb) return;
    const { max, trackW, thumbW } = geomRef.current;
    if (trackW <= 0) return;
    if (hideWhenNoOverflow && max <= 0) return;
    // ~30% longer than the proportional share (easier to grab),
    // with a track-relative floor, clamped to the track. Geometry
    // comes from the RO/contentKey cache so both ends remain
    // reachable without per-frame measurement.
    const x = max > 0 ? (scroller.scrollLeft / max) * (trackW - thumbW) : 0;
    thumb.style.width = `${thumbW}px`;
    thumb.style.transform = `translateX(${x}px)`;
    thumbXRef.current = x;
    thumb.setAttribute('aria-valuenow', String(Math.max(0, Math.round(scroller.scrollLeft))));
    thumb.setAttribute('aria-valuemax', String(Math.max(0, Math.round(max))));
  }, [getScroller, hideWhenNoOverflow]);

  const syncThumb = useCallback(() => {
    // Top strip hide/show must work even while display:none (track
    // then measures 0). Decide from scroller overflow first, restore
    // layout before measuring the track.
    if (hideWhenNoOverflow && rootRef.current) {
      const scroller = getScroller();
      if (!scroller) return;
      const max = scroller.scrollWidth - scroller.clientWidth;
      const shouldHide = max <= 0;
      const isHidden = rootRef.current.style.display === 'none';
      if (shouldHide !== isHidden) {
        rootRef.current.style.display = shouldHide ? 'none' : '';
      }
      if (shouldHide) {
        geomRef.current = { max, trackW: 0, thumbW: 0 };
        return;
      }
      // If we just unhid, fall through to measure with layout restored.
    }
    if (!measureGeom()) return;
    paintThumb();
  }, [measureGeom, paintThumb, getScroller, hideWhenNoOverflow]);

  useEffect(() => {
    const scroller = getScroller();
    if (!scroller) return;
    syncThumb();
    // Scroll: repaint only (cached geometry + live scrollLeft).
    // Resize/content: re-measure then repaint.
    scroller.addEventListener('scroll', paintThumb, { passive: true });
    const ro = new ResizeObserver(syncThumb);
    ro.observe(scroller);
    const table = getTable();
    if (table) ro.observe(table);
    return () => {
      scroller.removeEventListener('scroll', paintThumb);
      ro.disconnect();
    };
  }, [getScroller, getTable, syncThumb, paintThumb, contentKey, hideWhenNoOverflow]);

  const metricsFor = () => {
    const scroller = getScroller();
    if (!scroller) return null;
    // Drag uses cached geometry (measured on RO/contentKey) so
    // pointermove never forces layout mid-drag.
    const { max, trackW, thumbW } = geomRef.current;
    if (max <= 0 || trackW <= thumbW) return null;
    return { scroller, max, trackW, thumbW };
  };

  const onTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const m = metricsFor();
    if (!m) return;
    const rect = trackRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x >= thumbXRef.current && x <= thumbXRef.current + m.thumbW) {
      dragRef.current = { startX: e.clientX, startScroll: m.scroller.scrollLeft };
      trackRef.current!.setPointerCapture(e.pointerId);
    } else {
      // Track click: jump so the thumb centers on the pointer.
      m.scroller.scrollLeft = ((x - m.thumbW / 2) / (m.trackW - m.thumbW)) * m.max;
    }
  };

  const onTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const m = metricsFor();
    if (!drag || !m) return;
    const span = m.trackW - m.thumbW;
    if (span <= 0) return;
    m.scroller.scrollLeft = drag.startScroll + ((e.clientX - drag.startX) / span) * m.max;
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const step = (dir: 1 | -1) => {
    const scroller = getScroller();
    if (!scroller) return;
    scroller.scrollBy({ left: dir * scroller.clientWidth * 0.8, behavior: 'smooth' });
  };

  const onThumbKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const scroller = getScroller();
    if (!scroller) return;
    const max = scroller.scrollWidth - scroller.clientWidth;
    if (e.key === 'ArrowLeft') scroller.scrollLeft -= 40;
    else if (e.key === 'ArrowRight') scroller.scrollLeft += 40;
    else if (e.key === 'Home') scroller.scrollLeft = 0;
    else if (e.key === 'End') scroller.scrollLeft = max;
    else return;
    e.preventDefault();
  };

  return (
    <div ref={rootRef} className={cn('flex items-center gap-1', className)}>
      <button
        type="button"
        aria-label="Scroll table left"
        onClick={() => step(-1)}
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronLeft className="h-3 w-3" />
      </button>
      <div
        ref={trackRef}
        role="presentation"
        onPointerDown={onTrackPointerDown}
        onPointerMove={onTrackPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={TRACK_CLASS}
      >
        <div
          ref={thumbRef}
          role="slider"
          tabIndex={0}
          aria-label={label}
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={0}
          aria-valuenow={0}
          onKeyDown={onThumbKeyDown}
          className={THUMB_CLASS}
        />
      </div>
      <button
        type="button"
        aria-label="Scroll table right"
        onClick={() => step(1)}
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight className="h-3 w-3" />
      </button>
    </div>
  );
}

export interface TableFreezeMetrics {
  /** Rendered width of the No. column (0 when hidden). */
  noWidth: number;
  /** Visible width of the table viewport (0 until measured). */
  viewportWidth: number;
}

/**
 * Geometry for frozen columns, measured from the rendered DOM —
 * never hardcoded, so resizes, visibility toggles, and content
 * changes can't desync the sticky offsets. Updates only when a
 * measurement actually changes (no per-scroll work; scrolling
 * never touches this state).
 */
export function useTableFreezeMetrics(
  viewportRef: React.RefObject<HTMLDivElement | null>,
  contentKey: string,
): {
  noHeadRef: React.RefObject<HTMLTableCellElement | null>;
  nameHeadRef: React.RefObject<HTMLTableCellElement | null>;
  metrics: TableFreezeMetrics;
} {
  const noHeadRef = useRef<HTMLTableCellElement | null>(null);
  const nameHeadRef = useRef<HTMLTableCellElement | null>(null);
  const [metrics, setMetrics] = useState<TableFreezeMetrics>({
    noWidth: 0,
    viewportWidth: 0,
  });

  useEffect(() => {
    const sync = () => {
      const vp = viewportRef.current;
      if (!vp) return;
      const noWidth = noHeadRef.current?.offsetWidth ?? 0;
      const viewportWidth = vp.clientWidth;
      setMetrics((prev) =>
        prev.noWidth === noWidth && prev.viewportWidth === viewportWidth
          ? prev
          : { noWidth, viewportWidth }
      );
    };
    sync();
    const vp = viewportRef.current;
    if (!vp) return;
    const ro = new ResizeObserver(sync);
    ro.observe(vp);
    const table = vp.querySelector('table');
    if (table) ro.observe(table);
    const head = vp.querySelector('thead');
    if (head) ro.observe(head);
    return () => ro.disconnect();
  }, [viewportRef, contentKey]);

  return { noHeadRef, nameHeadRef, metrics };
}

/**
 * Wheel input for the table viewport, scoped to that element only.
 * Native listener (non-passive) so preventDefault reliably steers
 * deltas. Two cases, everything else passes through untouched:
 * Shift+wheel swaps the vertical delta onto the horizontal axis;
 * trackpad horizontal swipes apply their deltaX manually (the
 * viewport's horizontal axis is user-hidden, so those deltas would
 * otherwise go nowhere). Diagonal swipes keep their vertical
 * component — applied alongside — so vertical scrolling never
 * stalls mid-gesture. Plain wheel, inputs, and everything outside
 * the table behave exactly as before.
 */
export function useShiftWheel(viewportRef: React.RefObject<HTMLDivElement | null>, mountKey: string) {
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const scale = (d: number, mode: number) => (mode === 1 ? d * 16 : d);
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey) {
        if (e.deltaY === 0) return;
        e.preventDefault();
        vp.scrollLeft += scale(e.deltaY, e.deltaMode);
        return;
      }
      if (e.deltaX === 0) return;
      e.preventDefault();
      vp.scrollLeft += scale(e.deltaX, e.deltaMode);
      if (e.deltaY !== 0) vp.scrollTop += scale(e.deltaY, e.deltaMode);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [viewportRef, mountKey]);
}
