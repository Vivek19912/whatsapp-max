'use client';

import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { formatPlusDateTime, humanizePlusStage } from './plus-date';

interface HistoryRow {
  id: string;
  call_number: number;
  outcome: string;
  reason: string | null;
  other_reason: string | null;
  stage: string;
  followup_at: string | null;
  answers_snapshot: Array<{ key: string; label: string; type: string; value: unknown }>;
  call_duration_seconds: number | null;
  agent_name: string;
  created_at: string;
}

function fmtDur(sec: number | null): string | null {
  if (sec === null || sec === undefined) return null;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

export function PlusHistory({ runId, tableName, onClose }: { runId: string; tableName: string; onClose: () => void }) {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/plus-workspace/leads/${runId}/history`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { history?: HistoryRow[] } | null;
        if (!cancelled) setRows(json?.history ?? []);
      })
      .catch(() => {
        if (!cancelled) setRows([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId]);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="h-dvh max-h-dvh w-full overflow-y-auto rounded-none bg-background sm:h-auto sm:max-h-[88dvh] sm:w-[min(760px,94vw)] sm:rounded-xl sm:bg-popover sm:max-w-[760px]">
        <DialogHeader className="[padding-top:max(0px,env(safe-area-inset-top))]">
          <DialogTitle>Contact History</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{tableName}</p>
        {loading ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Loading history…</p>
        ) : !rows || rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">No contact history available yet.</p>
        ) : (
          <div className="space-y-3">
            {rows.map((h) => (
              <div key={h.id} className="overflow-hidden rounded-lg border border-border">
                <div className="flex items-center justify-between bg-muted/50 px-3 py-2">
                  <span className="text-sm font-semibold">Call #{h.call_number}</span>
                  <Badge variant="outline">{h.outcome === 'connected' ? 'Connected' : 'Not Connected'}</Badge>
                </div>
                <dl className="grid grid-cols-[38%_62%] text-sm sm:grid-cols-[30%_70%]">
                  {[
                    ['Date', formatPlusDateTime(h.created_at)],
                    ['Executive', h.agent_name],
                    ['Call Outcome', h.outcome === 'connected' ? 'Connected' : 'Not Connected'],
                    ...(h.outcome === 'not_connected' ? [['Reason', h.reason ?? '—']] : []),
                    ...(h.other_reason ? [['Other Reason', h.other_reason]] : []),
                    ['Stage', humanizePlusStage(h.stage)],
                    ['Next Follow-up', h.followup_at ? formatPlusDateTime(h.followup_at) : '—'],
                    ...(fmtDur(h.call_duration_seconds) ? [['Call Duration', fmtDur(h.call_duration_seconds) as string]] : []),
                  ].map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="border-t border-border bg-muted/20 px-3 py-1.5 text-muted-foreground">{k}</dt>
                      <dd className="break-words border-t border-border px-3 py-1.5">{v}</dd>
                    </div>
                  ))}
                  {(h.answers_snapshot ?? []).map((a) => (
                    <div key={a.key} className="contents">
                      <dt className="border-t border-border bg-muted/20 px-3 py-1.5 text-muted-foreground">{a.label}</dt>
                      <dd className="break-words border-t border-border px-3 py-1.5">
                        {Array.isArray(a.value) ? a.value.join(', ') : String(a.value ?? '—')}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
