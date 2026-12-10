'use client';

import { useState } from 'react';
import { Copy, Check, Phone } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PlusHistory } from './plus-history';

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
    <div className="space-y-4 p-5">
      {/* Top summary */}
      <div className="grid gap-3 rounded-lg border border-border bg-muted/30 p-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-muted-foreground">Campaign Name</p>
          <p className="text-sm font-medium">{lead.table_name}</p>
          {lead.meta?.campaign_name ? <p className="text-xs text-muted-foreground">{lead.meta.campaign_name}</p> : null}
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Contact Number</p>
          <p className="flex items-center gap-2 text-sm font-medium">
            {lead.phone ?? '—'}
            {lead.phone ? (
              <button type="button" onClick={copyNumber} aria-label="Copy number" className="rounded border border-border p-1 hover:bg-muted">
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </button>
            ) : null}
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Contact Name</p>
          <p className="text-sm font-medium">{lead.name ?? '—'}</p>
        </div>
      </div>

      {/* Contact History */}
      <Card>
        <CardContent className="flex items-center justify-between p-4">
          <span className="text-sm font-medium">Contact History</span>
          <Button variant="outline" size="sm" onClick={() => setHistoryOpen(true)}>
            View
          </Button>
        </CardContent>
      </Card>

      {/* Lead Information */}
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

      {/* Original Form Answers */}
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

      {/* Sticky Call Now */}
      <div className="sticky bottom-0 -mx-5 border-t border-border bg-background/95 px-5 py-3 backdrop-blur">
        <Button className="min-h-[44px] w-full" onClick={callNow} disabled={calling || !lead.phone}>
          <Phone className="size-4" /> {calling ? 'Queueing…' : 'Call Now'}
        </Button>
        <p className="mt-1 text-center text-[11px] text-muted-foreground">A dial request does not mean the call connected.</p>
      </div>

      {historyOpen ? <PlusHistory runId={lead.run_id} tableName={lead.table_name} onClose={() => setHistoryOpen(false)} /> : null}
    </div>
  );
}
