'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PlusHistory as PlusHistoryView } from './plus-history';
import { formatPlusDateTime } from './plus-date';

interface ReadonlyLead {
  run_id: string;
  flow_id: string;
  flow_name: string | null;
  table_name: string;
  contact_id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  started_at: string;
  source: string | null;
  answers: Record<string, string | null>;
  answer_labels: Record<string, string>;
  meta: { campaign_name: string | null; ad_name: string | null } | null;
}

export function PlusLeadReadonlyModal({ runId, tableName, onClose }: { runId: string; tableName?: string; onClose: () => void }) {
  const [lead, setLead] = useState<ReadonlyLead | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/plus-workspace/leads/${runId}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { lead?: ReadonlyLead; error?: string } | null;
        if (cancelled) return;
        if (!res.ok) throw new Error(json?.error || 'Could not load lead.');
        if (!json?.lead) throw new Error('Lead not found.');
        setLead(json.lead);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load lead.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId]);

  const entries = lead ? Object.entries(lead.answers).filter(([, v]) => v !== null && v !== '') : [];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="flex h-dvh max-h-dvh w-full flex-col gap-0 overflow-hidden rounded-none bg-background p-0 sm:h-auto sm:max-h-[92dvh] sm:w-[min(880px,94vw)] sm:rounded-xl sm:bg-popover sm:max-w-[880px]">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 [padding-top:max(1rem,env(safe-area-inset-top))]">
          <DialogTitle>Lead Details</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-5 animate-spin" /> Loading lead…
            </div>
          ) : error || !lead ? (
            <div className="space-y-3 px-5 py-8 text-center">
              <p className="text-sm text-destructive" role="alert">{error || 'Lead not found.'}</p>
            </div>
          ) : (
            <div className="space-y-4 p-4 sm:p-5">
              <div className="min-w-0 rounded-xl border border-border bg-muted/40 p-3.5">
                <p className="truncate text-lg leading-snug font-semibold break-words">{lead.name ?? 'Unknown contact'}</p>
                <p className="mt-1 text-base font-medium break-all tabular-nums">{lead.phone ?? '—'}</p>
                <p className="mt-1 text-[13px] text-muted-foreground">
                  {tableName ?? lead.table_name}
                  {lead.meta?.campaign_name ? ` · ${lead.meta.campaign_name}` : ''}
                </p>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">Contact History</span>
                <button
                  type="button"
                  onClick={() => setHistoryOpen(true)}
                  className="inline-flex min-h-[36px] items-center rounded-md border border-border px-3 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  View
                </button>
              </div>
              <section className="space-y-2 border-t border-border pt-4">
                <h3 className="text-sm font-semibold">Lead Information</h3>
                <dl className="grid gap-x-4 gap-y-2.5 text-sm sm:grid-cols-2">
                  <div className="min-w-0"><dt className="text-xs text-muted-foreground">Email</dt><dd className="font-medium break-words">{lead.email ?? '—'}</dd></div>
                  <div className="min-w-0"><dt className="text-xs text-muted-foreground">Source</dt><dd className="font-medium break-words">{lead.source ?? '—'}</dd></div>
                  <div className="min-w-0"><dt className="text-xs text-muted-foreground">Submitted On</dt><dd className="font-medium">{formatPlusDateTime(lead.started_at)}</dd></div>
                  {lead.meta?.ad_name ? <div className="min-w-0"><dt className="text-xs text-muted-foreground">Ad</dt><dd className="font-medium break-words">{lead.meta.ad_name}</dd></div> : null}
                </dl>
              </section>
              <section className="space-y-2 border-t border-border pt-4">
                <h3 className="text-sm font-semibold">Original Form Answers</h3>
                {entries.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No answers recorded.</p>
                ) : (
                  <dl className="grid gap-x-4 gap-y-3 text-sm sm:grid-cols-2">
                    {entries.map(([k, v]) => (
                      <div key={k} className="min-w-0">
                        <dt className="text-xs break-words text-muted-foreground">{lead.answer_labels[k] ?? k}</dt>
                        <dd className="font-medium break-words">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </section>
              <p className="text-center text-[11px] text-muted-foreground">Read-only view — no call, reservation, or disposition was created.</p>
              {historyOpen ? <PlusHistoryView runId={lead.run_id} tableName={tableName ?? lead.table_name} onClose={() => setHistoryOpen(false)} /> : null}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
