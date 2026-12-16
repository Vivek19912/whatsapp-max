'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight, CalendarClock, Loader2, Phone, PhoneOff, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PlusLeadModal } from '@/components/plus-workspace/plus-lead-modal';
import type { MyLeadsCounts } from '@/app/api/plus-workspace/my-leads/counts/route';
import type { MyLeadsCategory } from '@/lib/plus-workspace/my-leads';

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

const CARDS: Array<{ category: MyLeadsCategory; title: string; description: string }> = [
  { category: 'new', title: 'New / Unattempted Leads', description: 'Leads that have not received their first Workspace Plus disposition.' },
  { category: 'follow_up', title: 'Follow-up Leads', description: 'Leads with a scheduled follow-up after a connected call.' },
  { category: 'not_connected', title: 'Not Connected Leads', description: 'Leads whose latest call attempt was not connected.' },
];

export default function MyLeadsPage() {
  const router = useRouter();
  const [counts, setCounts] = useState<MyLeadsCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);
  const [countsError, setCountsError] = useState<string | null>(null);
  const [startingCategory, setStartingCategory] = useState<MyLeadsCategory | null>(null);
  const [activeCategory, setActiveCategory] = useState<MyLeadsCategory | null>(null);
  const [lead, setLead] = useState<PlusLeadPayload | null>(null);
  const [emptyMsg, setEmptyMsg] = useState<string | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadCounts = useCallback(async () => {
    setCountsLoading(true);
    setCountsError(null);
    try {
      const res = await fetch('/api/plus-workspace/my-leads/counts', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as { counts?: MyLeadsCounts; error?: string } | null;
      if (!res.ok) throw new Error(json?.error || 'Could not load counts.');
      setCounts(json?.counts ?? { new_total: 0, followup_total: 0, not_connected_total: 0, new_callable: 0, followup_callable: 0, not_connected_callable: 0 });
    } catch (err) {
      setCountsError(err instanceof Error ? err.message : 'Could not load counts.');
    } finally {
      setCountsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCounts();
  }, [loadCounts]);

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

  const startCalling = useCallback(async (category: MyLeadsCategory) => {
    if (startingCategory) return;
    setStartingCategory(category);
    setActiveCategory(category);
    setEmptyMsg(null);
    try {
      const res = await fetch('/api/plus-workspace/queue/next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category }),
      });
      const json = (await res.json().catch(() => null)) as {
        lead?: PlusLeadPayload['lead'] | null;
        plus_state?: PlusLeadPayload['plus_state'];
        reservation_id?: string;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(json?.error || 'Could not fetch a lead.');
      if (!json?.lead || !json.reservation_id) {
        setEmptyMsg('No leads available for calling in this category right now.');
        return;
      }
      setLead({ lead: json.lead, plus_state: json.plus_state ?? { stage: 'in_progress', next_followup_at: null }, reservation_id: json.reservation_id });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start calling.');
      setActiveCategory(null);
    } finally {
      setStartingCategory(null);
    }
  }, [startingCategory]);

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
      // Stay in category; refresh counts; fetch next from same category.
      void loadCounts();
      if (activeCategory) void startCalling(activeCategory);
    } else {
      setActiveCategory(null);
      setEmptyMsg(null);
    }
  }, [activeCategory, startCalling, loadCounts]);

  const totalFor = (c: MyLeadsCategory): number => {
    if (!counts) return 0;
    if (c === 'new') return counts.new_total;
    if (c === 'follow_up') return counts.followup_total;
    return counts.not_connected_total;
  };
  const callableFor = (c: MyLeadsCategory): number => {
    if (!counts) return 0;
    if (c === 'new') return counts.new_callable;
    if (c === 'follow_up') return counts.followup_callable;
    return counts.not_connected_callable;
  };
  const iconFor = (c: MyLeadsCategory) => {
    if (c === 'new') return <UserPlus className="size-[18px]" />;
    if (c === 'follow_up') return <CalendarClock className="size-[18px]" />;
    return <PhoneOff className="size-[18px]" />;
  };
  const slugFor = (c: MyLeadsCategory): string => {
    if (c === 'new') return 'new';
    if (c === 'follow_up') return 'follow-up';
    return 'not-connected';
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" className="min-h-[36px]" onClick={() => router.push('/plus-workspace')}>
          <ArrowLeft className="size-4" /> Workspace Plus
        </Button>
      </div>
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">My Leads</h1>
        <p className="mt-1 text-sm text-muted-foreground">View and call leads based on their current status.</p>
      </div>

      {countsLoading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-5 animate-spin" /> Loading lead counts…
        </div>
      ) : countsError ? (
        <div className="space-y-3 py-8 text-center">
          <p className="text-sm text-destructive" role="alert">{countsError}</p>
          <Button variant="outline" size="sm" onClick={() => void loadCounts()}>Retry</Button>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {CARDS.map((card) => {
            const total = totalFor(card.category);
            const callable = callableFor(card.category);
            const starting = startingCategory === card.category;
            return (
              <Card key={card.category} className="h-full">
                <CardContent className="flex h-full flex-col gap-3 p-4">
                  <div className="flex items-center gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                      {iconFor(card.category)}
                    </span>
                    <h2 className="text-sm font-semibold">{card.title}</h2>
                  </div>
                  <div>
                    <p className="text-[28px] leading-none font-semibold tracking-[-0.5px] tabular-nums" aria-live="polite">{total}</p>
                    <p className="mt-1.5">
                      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                        <Phone className="size-3" /> {callable} callable now
                      </span>
                    </p>
                  </div>
                  <div className="mt-auto grid w-full gap-2 sm:grid-cols-2">
                    <Button
                      variant="outline"
                      className="min-h-[40px] w-full"
                      onClick={() => router.push(`/plus-workspace/my-leads/${slugFor(card.category)}`)}
                    >
                      View Leads <ArrowRight className="size-4" />
                    </Button>
                    <Button
                      className="min-h-[40px] w-full"
                      disabled={starting || callable <= 0}
                      title={callable <= 0 ? 'No callable leads in this category right now' : `Start calling ${card.title}`}
                      onClick={() => void startCalling(card.category)}
                    >
                      {starting ? (<><Loader2 className="size-4 animate-spin" /> Finding…</>) : (<><Phone className="size-4" /> Start Calling</>)}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {emptyMsg ? (
        <div className="mt-4 rounded-md border border-border bg-muted/40 p-4 text-center text-sm" role="status">
          <p>{emptyMsg}</p>
          <div className="mt-3 flex flex-col justify-center gap-2 sm:flex-row">
            <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => { setEmptyMsg(null); setActiveCategory(null); void loadCounts(); }}>
              Back to My Leads
            </Button>
            <Button variant="ghost" size="sm" className="min-h-[44px]" onClick={() => router.push('/plus-workspace')}>
              Back to Workspace Plus
            </Button>
          </div>
        </div>
      ) : null}

      {lead ? (
        <PlusLeadModal payload={lead} onClose={(submitted) => closeLead(lead.lead.run_id, submitted)} />
      ) : null}
    </div>
  );
}
