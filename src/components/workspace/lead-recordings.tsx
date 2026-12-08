'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import {
  formatRecordingDuration,
  type CallRecording,
} from '@/lib/recordings/recordings';
import { RecordingPlayerPopover } from '@/components/recordings/recording-player-popover';

/**
 * Short lead timestamp used across Workspace detail surfaces
 * ("Dec 8, 10:55 AM"). Missing/invalid input stays missing —
 * callers render their own placeholder, never invented text.
 */
export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Meta "Additional Details" yes/no formatter shared by the desktop
 * drawer and the mobile bottom sheet. Missing stays missing.
 */
export function formatMetaYesNo(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const t = String(raw).trim();
  if (t === '') return null;
  const lowered = t.toLowerCase();
  if (['yes', 'true', '1', 'verified', 'y'].includes(lowered)) return 'Yes';
  if (['no', 'false', '0', 'unverified', 'n'].includes(lowered)) return 'No';
  return t;
}

/**
 * Lead recordings section: every recording for `contactId`, newest
 * first, each playable through the same authenticated audio proxy
 * as the table cell. Fetches the contact-scoped list only when
 * mounted (the mobile sheet and the desktop drawer both mount it
 * on open). Shared verbatim between both surfaces so playback,
 * loading, and empty states can never disagree.
 */
export function LeadRecordings({
  contactId,
  onHasRecordingsChange,
}: {
  contactId: string;
  /**
   * Optional observer for mobile conditional display: called once
   * with `recordings.length > 0` when a fetch SUCCEEDS. Loading and
   * failed requests report nothing (unknown) so callers never hide
   * the section on a guess. Desktop ignores it — rendering there
   * is byte-identical with or without it.
   */
  onHasRecordingsChange?: (hasRecordings: boolean) => void;
}) {
  const [recordings, setRecordings] = useState<CallRecording[] | null>(null);
  // Single floating player across the list — opening one
  // recording unmounts (and pauses) any other.
  const [openId, setOpenId] = useState<string | null>(null);
  const [autoplay, setAutoplay] = useState(false);
  const closePlayer = () => {
    setOpenId(null);
    setAutoplay(false);
  };
  // Ref mirror so the fetch effect below stays keyed on contactId
  // only (no refetch when the parent re-renders with a new closure).
  const onHasRecordingsChangeRef = useRef(onHasRecordingsChange);
  useEffect(() => {
    onHasRecordingsChangeRef.current = onHasRecordingsChange;
  });

  useEffect(() => {
    let cancelled = false;
    // `confirmed` is per-fetch: only a successful response proves
    // the count. Loading and failed requests report nothing, so a
    // conditional caller never mistakes them for "no recordings".
    let confirmed = false;
    fetch(
      `/api/recordings?contact_id=${encodeURIComponent(contactId)}&limit=50`
    )
      .then((res) => {
        confirmed = res.ok;
        return res.ok ? res.json() : null;
      })
      .then((body) => {
        if (!cancelled) {
          const list = (body?.recordings ?? []) as CallRecording[];
          setRecordings(list);
          if (confirmed) onHasRecordingsChangeRef.current?.(list.length > 0);
        }
      })
      .catch(() => {
        if (!cancelled) setRecordings([]);
      });
    return () => {
      cancelled = true;
    };
  }, [contactId]);

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-foreground text-sm font-semibold">
          Call Recordings
        </h3>
        <Link
          href={`/recordings/contact/${encodeURIComponent(contactId)}`}
          className="text-primary hover:text-primary/80 text-xs"
        >
          View All Recordings
        </Link>
      </div>
      {recordings === null ? (
        <p className="text-muted-foreground mt-1 text-sm">Loading…</p>
      ) : recordings.length === 0 ? (
        <p className="text-muted-foreground mt-1 text-sm">
          No recordings for this lead yet.
        </p>
      ) : (
        <ul className="mt-2 space-y-3">
          {recordings.map((r) => (
            <li key={r.id} className="space-y-1">
              <div className="text-muted-foreground flex items-center justify-between gap-2 text-xs">
                <span className="tabular-nums">
                  {formatDateTime(r.recorded_at ?? r.created_at)}
                </span>
                <span className="truncate">{r.uploader_name ?? 'Unknown'}</span>
              </div>
              <RecordingPlayerPopover
                recordingId={r.id}
                open={openId === r.id}
                autoplay={openId === r.id && autoplay}
                onOpenChange={(next) => {
                  if (next) setOpenId(r.id);
                  else if (openId === r.id) closePlayer();
                }}
                onPlayIntent={() => setAutoplay(true)}
                onClose={closePlayer}
                playLabel={`Play recording from ${formatDateTime(r.recorded_at ?? r.created_at)}`}
                durationText={formatRecordingDuration(r.duration_seconds)}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
