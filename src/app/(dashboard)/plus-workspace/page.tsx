'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, FileText, Headset, LayoutGrid, Loader2, Phone, Users } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useAuth } from '@/hooks/use-auth';
import { PlusLeadModal } from '@/components/plus-workspace/plus-lead-modal';
import { PlusCampaignsModal } from '@/components/plus-workspace/plus-campaigns-modal';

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
  const router = useRouter();
  const [accessLoading, setAccessLoading] = useState(true);
  const [allowed, setAllowed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [lead, setLead] = useState<PlusLeadPayload | null>(null);
  const [emptyMsg, setEmptyMsg] = useState<string | null>(null);
  const [nextAt, setNextAt] = useState<string | null>(null);
  // Campaign-scoped calling: when set, Start Calling and every automatic
  // next lead stay inside this campaign only (never falls back to all).
  const [activeCampaignId, setActiveCampaignId] = useState<string | null>(null);
  const [campaignsOpen, setCampaignsOpen] = useState(false);
  const [campaignsRefreshKey, setCampaignsRefreshKey] = useState(0);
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

  const startCalling = useCallback(async (flowId?: string | null) => {
    if (starting) return;
    const scopeId = flowId ?? null;
    setActiveCampaignId(scopeId);
    setStarting(true);
    setEmptyMsg(null);
    try {
      const res = await fetch('/api/plus-workspace/queue/next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scopeId ? { flow_id: scopeId } : {}),
      });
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
        // Campaign-scoped queue: never fall back to other campaigns — show the
        // campaign-specific empty state with a way back to the campaign list.
        setEmptyMsg(
          scopeId
            ? 'No leads available for calling in this campaign right now.'
            : (json?.message || 'No leads available for calling right now.')
        );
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
      // Stay inside the campaign that started this calling session.
      void startCalling(activeCampaignId);
      // Campaign statistics may have changed (new stage) — refresh on next open.
      setCampaignsRefreshKey((k) => k + 1);
    } else {
      // Manual close ends the scoped session.
      setActiveCampaignId(null);
    }
  }, [startCalling, activeCampaignId]);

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
            <h1 className="text-xl font-semibold">Workspace Plus</h1>
            <p className="text-sm text-muted-foreground">Workspace Plus is not enabled for your account. Contact your owner or admin.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const firstName = (user as { user_metadata?: { full_name?: string } } | null)?.user_metadata?.full_name ?? 'Agent';

  return (
    <div className="mx-auto max-w-4xl py-8">
      <div className="mb-6 text-center">
        <h1 className="text-2xl font-bold tracking-tight">Workspace Plus</h1>
        <p className="mt-1 text-sm text-muted-foreground">Welcome, {String(firstName).split(' ')[0] || 'Agent'}</p>
        <p className="mt-1 text-sm text-muted-foreground">Start calling your assigned leads and complete their dispositions.</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Card>
          <CardContent className="flex h-full flex-col items-center gap-3 p-6 text-center">
            <Headset className="size-9 text-primary" />
            <div>
              <h2 className="text-base font-semibold">Start Calling</h2>
              <p className="mt-1 text-sm text-muted-foreground">Start calling across all eligible campaigns by priority.</p>
            </div>
            <Button
              size="lg"
              className="mt-auto min-h-[44px] w-full px-8"
              disabled={starting}
              onClick={() => void startCalling(null)}
            >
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
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex h-full flex-col items-center gap-3 p-6 text-center">
            <LayoutGrid className="size-9 text-primary" />
            <div>
              <h2 className="text-base font-semibold">My Campaigns</h2>
              <p className="mt-1 text-sm text-muted-foreground">View and call leads campaign-wise.</p>
            </div>
            <Button size="lg" variant="outline" className="mt-auto min-h-[44px] w-full px-8" onClick={() => setCampaignsOpen(true)}>
              View Campaigns <ArrowRight className="size-4" />
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex h-full flex-col items-center gap-3 p-6 text-center">
            <Users className="size-9 text-primary" />
            <div>
              <h2 className="text-base font-semibold">My Leads</h2>
              <p className="mt-1 text-sm text-muted-foreground">View and call leads based on their current status.</p>
            </div>
            <Button size="lg" variant="outline" className="mt-auto min-h-[44px] w-full px-8" onClick={() => router.push('/plus-workspace/my-leads')}>
              View Leads <ArrowRight className="size-4" />
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex h-full flex-col items-center gap-3 p-6 text-center">
            <FileText className="size-9 text-primary" />
            <div>
              <h2 className="text-base font-semibold">My Reports</h2>
              <p className="mt-1 text-sm text-muted-foreground">Track your calling performance and activity.</p>
            </div>
            <Button size="lg" variant="outline" className="mt-auto min-h-[44px] w-full px-8" onClick={() => router.push('/plus-workspace/reports')}>
              View Reports <ArrowRight className="size-4" />
            </Button>
          </CardContent>
        </Card>
      </div>

      {emptyMsg ? (
        <div className="mt-4 rounded-md border border-border bg-muted/40 p-4 text-center text-sm" role="status">
          <p>{emptyMsg}</p>
          {nextAt && !activeCampaignId ? (
            <p className="mt-1 text-muted-foreground">Next follow-up: {new Date(nextAt).toLocaleString()}</p>
          ) : null}
          {activeCampaignId ? (
            <div className="mt-3 flex flex-col justify-center gap-2 sm:flex-row">
              <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => setCampaignsOpen(true)}>
                My Campaigns
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="min-h-[44px]"
                onClick={() => {
                  setActiveCampaignId(null);
                  setEmptyMsg(null);
                  setNextAt(null);
                }}
              >
                Back to Workspace Plus
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <PlusCampaignsModal
        open={campaignsOpen}
        onOpenChange={setCampaignsOpen}
        refreshKey={campaignsRefreshKey}
        onStartCampaign={(flowId) => {
          setCampaignsOpen(false);
          void startCalling(flowId);
        }}
      />

      {lead ? (
        <PlusLeadModal
          payload={lead}
          onClose={(submitted) => closeLead(lead.lead.run_id, submitted)}
        />
      ) : null}
    </div>
  );
}
