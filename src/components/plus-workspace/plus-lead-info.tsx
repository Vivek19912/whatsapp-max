'use client';

import { useState } from 'react';
import { Copy, Check, Phone } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { PlusHistory } from './plus-history';
import { formatPlusDateTime } from './plus-date';

interface Lead {
  run_id: string;
  flow_id: string;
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

export function PlusLeadInfo({ lead, onCall }: { lead: Lead; onCall: () => void }) {
  const [copied, setCopied] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [calling, setCalling] = useState(false);

  async function copyNumber() {
    if (!lead.phone) return;
    try {
      await navigator.clipboard.writeText(lead.phone);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Could not copy number.');
    }
  }

  async function callNow() {
    if (!lead.phone || calling) return;
    const isMobileDevice = /Android|iPhone|iPad/i.test(navigator.userAgent);
    // Platform-specific single mechanism (matches Workspace DialAction):
    // Android/iOS -> native tel: only (CallVault companion handles device routing).
    // Desktop -> server dial-request only (sidecar pushes to connected device).
    // Never both: one click must not create two calling mechanisms.
    if (isMobileDevice) {
      window.location.href = `tel:${lead.phone.replace(/\s/g, '')}`;
      toast.success('Opening dialer on this device.');
      onCall();
      return;
    }
    setCalling(true);
    try {
      const res = await fetch('/api/dial-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone_number: lead.phone,
          contact_id: lead.contact_id ?? undefined,
          flow_id: lead.flow_id ?? undefined,
          run_id: lead.run_id,
          idempotency_key: `plus:${lead.run_id}:${Date.now()}`,
        }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || 'Could not queue the call.');
      }
      toast.success('Dial request sent. Your device will open the dialer.');
      onCall();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start the call.');
    } finally {
      setCalling(false);
    }
  }

  const entries = Object.entries(lead.answers).filter(([, v]) => v !== null && v !== '');

  return (
    <div className="flex min-h-full flex-col gap-4 p-4 sm:p-5">
      {/* Contact priority block: name + number first, campaign as context. */}
      <div className="min-w-0 rounded-xl border border-border bg-muted/40 p-3.5">
        <p className="truncate text-lg leading-snug font-semibold break-words">{lead.name ?? 'Unknown contact'}</p>
        <p className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-base font-medium tabular-nums">
          <span className="break-all">{lead.phone ?? '—'}</span>
          {lead.phone ? (
            <button
              type="button"
              onClick={copyNumber}
              aria-label="Copy number"
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </button>
          ) : null}
        </p>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {lead.table_name}
          {lead.meta?.campaign_name ? ` · ${lead.meta.campaign_name}` : ''}
        </p>
      </div>

      {/* Contact History — inline row, no nested card. */}
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">Contact History</span>
        <Button variant="outline" size="sm" className="min-h-[36px]" onClick={() => setHistoryOpen(true)}>
          View
        </Button>
      </div>

      {/* Lead Information */}
      <section className="space-y-2 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">Lead Information</h3>
        <dl className="grid gap-x-4 gap-y-2.5 text-sm sm:grid-cols-2">
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Email</dt><dd className="font-medium break-words">{lead.email ?? '—'}</dd></div>
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Source</dt><dd className="font-medium break-words">{lead.source ?? '—'}</dd></div>
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Submitted On</dt><dd className="font-medium">{formatPlusDateTime(lead.started_at)}</dd></div>
          {lead.meta?.ad_name ? <div className="min-w-0"><dt className="text-xs text-muted-foreground">Ad</dt><dd className="font-medium break-words">{lead.meta.ad_name}</dd></div> : null}
        </dl>
      </section>

      {/* Original Form Answers */}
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

      {/* Sticky Call Now */}
      <div className="sticky bottom-0 mt-auto -mx-4 border-t border-border bg-background/95 px-4 py-3 backdrop-blur [padding-bottom:calc(0.75rem+env(safe-area-inset-bottom))] sm:-mx-5 sm:px-5">
        <Button className="min-h-[44px] w-full" onClick={callNow} disabled={calling || !lead.phone}>
          <Phone className="size-4" /> {calling ? 'Queueing…' : 'Call Now'}
        </Button>
        <p className="mt-1 text-center text-[11px] text-muted-foreground">A dial request does not mean the call connected.</p>
      </div>

      {historyOpen ? <PlusHistory runId={lead.run_id} tableName={lead.table_name} onClose={() => setHistoryOpen(false)} /> : null}
    </div>
  );
}
