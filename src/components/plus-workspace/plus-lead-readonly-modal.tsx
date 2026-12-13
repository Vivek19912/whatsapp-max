'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card, CardContent } from '@/components/ui/card';
import { PlusHistory as PlusHistoryView } from './plus-history';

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
      <DialogContent className="flex max-h-[90vh] w-[min(960px,92vw)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[960px]">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4">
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
            <div className="space-y-4 p-5">
              <div className="grid gap-3 rounded-lg border border-border bg-muted/30 p-4 sm:grid-cols-3">
                <div>
                  <p className="text-xs text-muted-foreground">Campaign Name</p>
                  <p className="text-sm font-medium">{tableName ?? lead.table_name}</p>
                  {lead.meta?.campaign_name ? <p className="text-xs text-muted-foreground">{lead.meta.campaign_name}</p> : null}
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Contact Number</p>
                  <p className="text-sm font-medium">{lead.phone ?? '—'}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Contact Name</p>
                  <p className="text-sm font-medium">{lead.name ?? '—'}</p>
                </div>
              </div>
              <Card>
                <CardContent className="flex items-center justify-between p-4">
                  <span className="text-sm font-medium">Contact History</span>
                  <button
                    type="button"
                    onClick={() => setHistoryOpen(true)}
                    className="inline-flex min-h-[36px] items-center rounded-md border border-border px-3 text-sm font-medium hover:bg-muted"
                  >
                    View
                  </button>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="space-y-2 p-4">
                  <h3 className="text-sm font-semibold">Lead Information</h3>
                  <dl className="grid gap-2 text-sm sm:grid-cols-2">
                    <div><dt className="text-muted-foreground">Email</dt><dd>{lead.email ?? '—'}</dd></div>
                    <div><dt className="text-muted-foreground">Source</dt><dd>{lead.source ?? '—'}</dd></div>
                    <div><dt className="text-muted-foreground">Submitted On</dt><dd>{new Date(lead.started_at).toLocaleString()}</dd></div>
                    {lead.meta?.ad_name ? <div><dt className="text-muted-foreground">Ad</dt><dd>{lead.meta.ad_name}</dd></div> : null}
                  </dl>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="space-y-2 p-4">
                  <h3 className="text-sm font-semibold">Original Form Answers</h3>
                  {entries.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No answers recorded.</p>
                  ) : (
                    <dl className="grid gap-3 text-sm sm:grid-cols-2">
                      {entries.map(([k, v]) => (
                        <div key={k} className="min-w-0">
                          <dt className="text-muted-foreground">{lead.answer_labels[k] ?? k}</dt>
                          <dd className="break-words">{v}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </CardContent>
              </Card>
              <p className="text-center text-[11px] text-muted-foreground">Read-only view — no call, reservation, or disposition was created.</p>
              {historyOpen ? <PlusHistoryView runId={lead.run_id} tableName={tableName ?? lead.table_name} onClose={() => setHistoryOpen(false)} /> : null}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
