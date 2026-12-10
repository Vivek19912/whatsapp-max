'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Headset, Loader2, Phone } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useAuth } from '@/hooks/use-auth';
import { PlusLeadModal } from '@/components/plus-workspace/plus-lead-modal';

interface PlusLeadPayload {
  lead: {
    run_id: string;
    flow_id: string;
    flow_name: string | null;
    table_name: string;
    contact_id: string | null;
    conversation_id: string | null;
    name: string | null;
    phone: string | null;
    email: string | null;
    started_at: string;
    source: string | null;
    answers: Record<string, string | null>;
    answer_labels: Record<string, string>;
    meta: { campaign_name: string | null; ad_name: string | null } | null;
  };
  plus_state: { stage: string; next_followup_at: string | null };
  reservation_id: string;
}

export default function PlusWorkspacePage() {
  const { user } = useAuth();
  const [accessLoading, setAccessLoading] = useState(true);
  const [allowed, setAllowed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [lead, setLead] = useState<PlusLeadPayload | null>(null);
  const [emptyMsg, setEmptyMsg] = useState<string | null>(null);
  const [nextAt, setNextAt] = useState<string | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/plus-workspace/access', { cache: 'no-store' })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setAccessLoading(false);
          return;
        }
        const json = (await res.json().catch(() => null)) as {
          access?: { plus_enabled?: boolean };
        } | null;
        if (!cancelled) {
          setAllowed(json?.access?.plus_enabled === true);
          setAccessLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setAccessLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Internal reservation renewal (no UI timer): keeps long calls (>10m) alive.
  useEffect(() => {
    if (!lead?.reservation_id) return;
    heartbeatRef.current = setInterval(() => {
      fetch('/api/plus-workspace/queue/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reservation_id: lead.reservation_id }),
      }).catch(() => {});
    }, 5 * 60 * 1000);
    return () => {
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    };
  }, [lead?.reservation_id]);

  const startCalling = useCallback(async () => {
    if (starting) return;
    setStarting(true);
    setEmptyMsg(null);
    try {
      const res = await fetch('/api/plus-workspace/queue/next', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const json = (await res.json().catch(() => null)) as {
        lead?: PlusLeadPayload['lead'] | null;
        plus_state?: PlusLeadPayload['plus_state'];
        reservation_id?: string;
        message?: string;
        next_followup_at?: string | null;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(json?.error || 'Could not fetch a lead.');
      if (!json?.lead || !json.reservation_id) {
        setEmptyMsg(json?.message || 'No leads available for calling right now.');
        setNextAt(json?.next_followup_at ?? null);
        return;
      }
      setLead({ lead: json.lead, plus_state: json.plus_state ?? { stage: 'in_progress', next_followup_at: null }, reservation_id: json.reservation_id });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start calling.');
    } finally {
      setStarting(false);
    }
  }, [starting]);

  const closeLead = useCallback(async (runId: string | null, submitted: boolean) => {
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
    if (runId && !submitted) {
      try {
        await fetch('/api/plus-workspace/queue/release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flow_run_id: runId }),
        });
      } catch {
        // ignore
      }
    }
    setLead(null);
    if (submitted) {
      void startCalling();
    }
  }, [startCalling]);

  if (accessLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }
  if (!allowed) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Card>
          <CardContent className="space-y-2 p-6 text-center">
            <Headset className="mx-auto size-8 text-muted-foreground" />
            <h1 className="text-xl font-semibold">Plus Workspace</h1>
            <p className="text-sm text-muted-foreground">Plus Workspace is not enabled for your account. Contact your owner or admin.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const firstName = (user as { user_metadata?: { full_name?: string } } | null)?.user_metadata?.full_name ?? 'Agent';

  return (
    <div className="mx-auto max-w-2xl py-8">
      <Card>
        <CardContent className="space-y-4 p-6 text-center sm:p-8">
          <Headset className="mx-auto size-10 text-primary" />
          <h1 className="text-2xl font-bold tracking-tight">Plus Workspace</h1>
          <p className="text-sm text-muted-foreground">Welcome, {String(firstName).split(' ')[0] || 'Agent'}</p>
          <p className="text-sm text-muted-foreground">Start calling your assigned leads and complete their dispositions.</p>
          <Button size="lg" className="min-h-[44px] px-8" disabled={starting} onClick={startCalling}>
            {starting ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Finding your next lead…
              </>
            ) : (
              <>
                <Phone className="size-4" /> Start Calling
              </>
            )}
          </Button>
          {emptyMsg ? (
            <div className="rounded-md border border-border bg-muted/40 p-4 text-sm">
              <p>{emptyMsg}</p>
              {nextAt ? <p className="mt-1 text-muted-foreground">Next follow-up: {new Date(nextAt).toLocaleString()}</p> : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {lead ? (
        <PlusLeadModal
          payload={lead}
          onClose={(submitted) => closeLead(lead.lead.run_id, submitted)}
        />
      ) : null}
    </div>
  );
}
