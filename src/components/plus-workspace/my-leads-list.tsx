'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ChevronLeft, ChevronRight, Loader2, Phone, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PlusLeadModal } from './plus-lead-modal';
import { PlusLeadReadonlyModal } from './plus-lead-readonly-modal';
import { plusCampaignDisplayName } from './plus-campaigns-modal';
import { formatPlusDateTime } from './plus-date';
import { myLeadsStageLabel, type MyLeadsCategory } from '@/lib/plus-workspace/my-leads';

export interface MyLeadRow {
  run_id: string;
  flow_id: string;
  flow_name: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  started_at: string;
  stage: string | null;
  next_followup_at: string | null;
  last_outcome: string | null;
}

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

const CATEGORY_META: Record<MyLeadsCategory, { title: string; slug: string }> = {
  new: { title: 'New / Unattempted Leads', slug: 'new' },
  follow_up: { title: 'Follow-up Leads', slug: 'follow-up' },
  not_connected: { title: 'Not Connected Leads', slug: 'not-connected' },
};

function formatFollowup(v: string | null): string {
  return formatPlusDateTime(v);
}

function formatOutcome(v: string | null, hasDisposition: boolean): string {
  if (!hasDisposition || !v) return '—';
  if (v === 'connected') return 'Connected';
  if (v === 'not_connected') return 'Not Connected';
  return v;
}

export function MyLeadsList({ category }: { category: MyLeadsCategory }) {
  const router = useRouter();
  const meta = CATEGORY_META[category];
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [campaignFilter, setCampaignFilter] = useState<string>('all');
  const [followupFilter, setFollowupFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [leads, setLeads] = useState<MyLeadRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [campaigns, setCampaigns] = useState<Array<{ flowId: string; flowName: string | null }>>([]);
  const [starting, setStarting] = useState(false);
  const [lead, setLead] = useState<PlusLeadPayload | null>(null);
  const [emptyMsg, setEmptyMsg] = useState<string | null>(null);
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [viewTableName, setViewTableName] = useState<string | undefined>(undefined);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Debounce search input (server-side search).
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [campaignFilter, followupFilter, pageSize, category]);

  // Campaign options for filter (reuse My Campaigns aggregate).
  useEffect(() => {
    let cancelled = false;
    fetch('/api/plus-workspace/campaigns', { cache: 'no-store' })
      .then(async (res) => {
        if (cancelled) return;
        const json = (await res.json().catch(() => null)) as { campaigns?: Array<{ flowId: string; flowName: string | null }> } | null;
        if (res.ok && json?.campaigns) setCampaigns(json.campaigns);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' : 'UTC';
      const params = new URLSearchParams({
        category,
        page: String(page),
        page_size: String(pageSize),
        followup: followupFilter,
        tz,
      });
      if (debouncedSearch) params.set('search', debouncedSearch);
      if (campaignFilter !== 'all') params.set('flow_id', campaignFilter);
      const res = await fetch(`/api/plus-workspace/my-leads?${params.toString()}`, { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as { leads?: MyLeadRow[]; total?: number; error?: string } | null;
      if (!res.ok) throw new Error(json?.error || 'Could not load leads.');
      const nextLeads = json?.leads ?? [];
      const nextTotal = Number(json?.total ?? 0) || 0;
      const nextPages = Math.max(1, Math.ceil(nextTotal / pageSize));
      // Out-of-range page (e.g. records disposed on another page): clamp to
      // the last valid page and reload instead of showing zero total.
      if (nextLeads.length === 0 && nextTotal > 0 && page > nextPages) {
        setPage(nextPages);
        return;
      }
      setLeads(nextLeads);
      setTotal(nextTotal);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load leads.');
      setLeads([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [category, debouncedSearch, campaignFilter, followupFilter, page, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // Heartbeat for calling reservation.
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
      const body: Record<string, unknown> = { category };
      if (campaignFilter !== 'all') body.flow_id = campaignFilter;
      const res = await fetch('/api/plus-workspace/queue/next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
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
    } finally {
      setStarting(false);
    }
  }, [starting, category, campaignFilter]);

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
      // Stay in category + campaign scope; refresh list (counts may have changed).
      void startCalling();
      void load();
    }
  }, [startCalling, load]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const startNo = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const endNo = Math.min(total, safePage * pageSize);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" className="min-h-[36px]" onClick={() => router.push('/plus-workspace/my-leads')}>
          <ArrowLeft className="size-4" /> My Leads
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-xl font-bold tracking-tight">{meta.title}</h1>
          <p className="text-sm text-muted-foreground">{total} lead{total === 1 ? '' : 's'}</p>
        </div>
        <Button size="sm" className="min-h-[44px]" disabled={starting} onClick={() => void startCalling()}>
          {starting ? (<><Loader2 className="size-4 animate-spin" /> Finding…</>) : (<><Phone className="size-4" /> Start Calling</>)}
        </Button>
      </div>

      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-[1fr_220px_180px]">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by contact name or number"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
            aria-label="Search by contact name or number"
          />
        </div>
        <Select value={campaignFilter} onValueChange={(v) => setCampaignFilter(typeof v === 'string' && v ? v : 'all')}>
          <SelectTrigger aria-label="Filter by campaign"><SelectValue placeholder="All campaigns">{campaignFilter === 'all' ? 'All campaigns' : plusCampaignDisplayName(campaigns.find((c) => c.flowId === campaignFilter)?.flowName)}</SelectValue></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All campaigns</SelectItem>
            {campaigns.map((c) => (
              <SelectItem key={c.flowId} value={c.flowId}>{plusCampaignDisplayName(c.flowName)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {category !== 'new' ? (
          <Select value={followupFilter} onValueChange={(v) => setFollowupFilter(typeof v === 'string' && v ? v : 'all')}>
            <SelectTrigger aria-label="Filter by follow-up"><SelectValue placeholder="All follow-ups">{{ all: 'All', overdue: 'Overdue', today: 'Today', upcoming: 'Upcoming' }[followupFilter] ?? 'All follow-ups'}</SelectValue></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="overdue">Overdue</SelectItem>
              <SelectItem value="today">Today</SelectItem>
              <SelectItem value="upcoming">Upcoming</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v) || 50)}>
            <SelectTrigger aria-label="Leads per page"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="25">25 / page</SelectItem>
              <SelectItem value="50">50 / page</SelectItem>
              <SelectItem value="100">100 / page</SelectItem>
            </SelectContent>
          </Select>
        )}
      </div>

      {category !== 'new' ? (
        <div className="mb-4 flex items-center justify-end gap-2 text-sm">
          <span className="text-muted-foreground">Per page</span>
          <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v) || 50)}>
            <SelectTrigger className="w-[110px]" aria-label="Leads per page"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="25">25</SelectItem>
              <SelectItem value="50">50</SelectItem>
              <SelectItem value="100">100</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}

      {emptyMsg ? (
        <div className="mb-4 rounded-md border border-border bg-muted/40 p-4 text-center text-sm" role="status">
          <p>{emptyMsg}</p>
          <div className="mt-3 flex flex-col justify-center gap-2 sm:flex-row">
            <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => router.push('/plus-workspace/my-leads')}>
              Back to My Leads
            </Button>
            <Button variant="ghost" size="sm" className="min-h-[44px]" onClick={() => router.push('/plus-workspace')}>
              Back to Workspace Plus
            </Button>
          </div>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-5 animate-spin" /> Loading leads…
        </div>
      ) : loadError ? (
        <div className="space-y-3 py-8 text-center">
          <p className="text-sm text-destructive" role="alert">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
        </div>
      ) : leads.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">No leads found in this category.</p>
      ) : (
        <>
          <div className="hidden max-h-[68vh] overflow-auto rounded-md border border-border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="sticky top-0 z-10 bg-card">No.</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Campaign Name</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Contact Name</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Contact Number</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Follow-up</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Lead Stage</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card">Last Call Outcome</TableHead>
                  <TableHead className="sticky top-0 z-10 bg-card text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {leads.map((l, i) => {
                  const hasDisp = category !== 'new';
                  const no = (safePage - 1) * pageSize + i + 1;
                  return (
                    <TableRow key={l.run_id}>
                      <TableCell className="py-1.5 tabular-nums text-muted-foreground">{no}</TableCell>
                      <TableCell className="max-w-56 py-1.5 font-medium break-words">{plusCampaignDisplayName(l.flow_name)}</TableCell>
                      <TableCell className="py-1.5 break-words">{l.contact_name ?? '—'}</TableCell>
                      <TableCell className="py-1.5 break-words tabular-nums">{l.contact_phone ?? '—'}</TableCell>
                      <TableCell className="py-1.5 whitespace-nowrap">{formatFollowup(l.next_followup_at)}</TableCell>
                      <TableCell className="py-1.5">{myLeadsStageLabel(l.stage, hasDisp || !!l.last_outcome)}</TableCell>
                      <TableCell className="py-1.5">{formatOutcome(l.last_outcome, hasDisp || !!l.last_outcome)}</TableCell>
                      <TableCell className="py-1.5 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-[36px]"
                          onClick={() => {
                            setViewRunId(l.run_id);
                            setViewTableName(plusCampaignDisplayName(l.flow_name));
                          }}
                        >
                          View
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-3 md:hidden">
            {leads.map((l, i) => {
              const hasDisp = category !== 'new';
              const no = (safePage - 1) * pageSize + i + 1;
              return (
                <Card key={l.run_id}>
                  <CardContent className="space-y-2 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 text-sm font-semibold break-words">
                        <span className="text-muted-foreground">{no}. </span>
                        {l.contact_name ?? 'Unknown'}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-[36px] shrink-0"
                        onClick={() => {
                          setViewRunId(l.run_id);
                          setViewTableName(plusCampaignDisplayName(l.flow_name));
                        }}
                      >
                        View
                      </Button>
                    </div>
                    <dl className="grid grid-cols-2 gap-2 text-sm">
                      <div><dt className="text-[11px] text-muted-foreground">Campaign</dt><dd className="break-words font-medium">{plusCampaignDisplayName(l.flow_name)}</dd></div>
                      <div><dt className="text-[11px] text-muted-foreground">Number</dt><dd className="break-words tabular-nums">{l.contact_phone ?? '—'}</dd></div>
                      <div><dt className="text-[11px] text-muted-foreground">Follow-up</dt><dd className="break-words">{formatFollowup(l.next_followup_at)}</dd></div>
                      <div><dt className="text-[11px] text-muted-foreground">Stage</dt><dd>{myLeadsStageLabel(l.stage, hasDisp || !!l.last_outcome)}</dd></div>
                      <div className="col-span-2"><dt className="text-[11px] text-muted-foreground">Last Call Outcome</dt><dd>{formatOutcome(l.last_outcome, hasDisp || !!l.last_outcome)}</dd></div>
                    </dl>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm">
            <p className="text-muted-foreground" aria-live="polite">
              {startNo}–{endNo} of {total}
            </p>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" className="min-h-[36px]" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} aria-label="Previous page">
                <ChevronLeft className="size-4" /> Prev
              </Button>
              <span className="tabular-nums" aria-current="page">Page {safePage} of {totalPages}</span>
              <Button variant="outline" size="sm" className="min-h-[36px]" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} aria-label="Next page">
                Next <ChevronRight className="size-4" />
              </Button>
            </div>
          </div>
          <div className="mt-4 text-center">
            <Link href="/plus-workspace/my-leads" className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">Back to My Leads</Link>
          </div>
        </>
      )}

      {viewRunId ? (
        <PlusLeadReadonlyModal key={viewRunId} runId={viewRunId} tableName={viewTableName} onClose={() => { setViewRunId(null); setViewTableName(undefined); }} />
      ) : null}

      {lead ? (
        <PlusLeadModal payload={lead} onClose={(submitted) => closeLead(lead.lead.run_id, submitted)} />
      ) : null}
    </div>
  );
}
