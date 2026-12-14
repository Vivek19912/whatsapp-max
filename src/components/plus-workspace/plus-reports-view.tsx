'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import {
  PLUS_REPORTS_RANGE_OPTIONS,
  fetchPlusReports,
  plusReportsWindow,
  resolvePlusReportsTimeZone,
  type PlusAgentReport,
  type PlusReportsRangeKey,
  type PlusReportsResponse,
} from '@/lib/plus-workspace/reports';
import { cn } from '@/lib/utils';

type AgentOption = { id: string; label: string };

function formatRate(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '0%';
  if (v === 0) return '0%';
  return `${v.toFixed(1)}%`;
}

function formatCount(v: number): string {
  return Number.isFinite(v) ? v.toLocaleString('en-IN') : '—';
}

function formatTs(v: string | null, tz: string, singleDay: boolean): string {
  if (!v) return '—';
  try {
    const d = new Date(v);
    if (singleDay) {
      return new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: true }).format(d);
    }
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
    }).format(d);
  } catch {
    return '—';
  }
}

function MetricCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardContent className="p-4 sm:p-5">
        <p className="text-[13px] font-medium text-muted-foreground">{label}</p>
        <p className="mt-1 text-2xl font-bold tracking-tight">{value}</p>
        {sub ? <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p> : null}
      </CardContent>
    </Card>
  );
}

export function PlusReportsView() {
  const { user } = useAuth();
  const role = ((user as { account_role?: string } | null)?.account_role ?? 'agent') as string;
  const canSeeTeam = role === 'admin' || role === 'owner';
  const browserTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
    } catch {
      return 'Asia/Kolkata';
    }
  }, []);
  const [tz] = useState(() => resolvePlusReportsTimeZone(browserTz));
  const [rangeKey, setRangeKey] = useState<PlusReportsRangeKey>('today');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [agent, setAgent] = useState('me');
  const [roster, setRoster] = useState<AgentOption[]>([]);
  const [data, setData] = useState<PlusReportsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const rangeLabel = useMemo(
    () => PLUS_REPORTS_RANGE_OPTIONS.find((o) => o.key === rangeKey)?.label ?? rangeKey,
    [rangeKey]
  );
  const agentLabel = useMemo(() => {
    if (agent === 'all') return 'All Agents';
    if (agent === 'me') return 'My Reports';
    return roster.find((r) => r.id === agent)?.label ?? agent.slice(0, 8);
  }, [agent, roster]);
  const window = useMemo(() => {
    try {
      return plusReportsWindow(rangeKey, Date.now(), tz, rangeKey === 'custom' ? { from: customFrom, to: customTo } : undefined);
    } catch {
      return null;
    }
  }, [rangeKey, tz, customFrom, customTo]);

  const load = useCallback(async () => {
    if (!window) {
      setError('Select a valid custom date range.');
      setLoading(false);
      return;
    }
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const json = await fetchPlusReports({ fromISO: window.fromISO, toISO: window.toISO, agent, tz }, ctrl.signal);
      if (reqId.current !== id) return;
      setData(json);
      if (json.scope === 'team') {
        setRoster([
          { id: 'all', label: 'All Agents' },
          { id: 'me', label: 'My Reports' },
          ...json.agents.map((a) => ({ id: a.agentUserId, label: a.agentName ?? a.agentUserId.slice(0, 8) })),
        ]);
      }
    } catch (err) {
      if (reqId.current !== id) return;
      setError(err instanceof Error ? err.message : 'Could not load reports.');
    } finally {
      clearTimeout(timer);
      if (reqId.current === id) setLoading(false);
    }
  }, [window, agent, tz]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (canSeeTeam) return;
    setAgent('me');
  }, [canSeeTeam]);

  const focus: PlusAgentReport | null = useMemo(() => {
    if (!data) return null;
    if (data.scope === 'team') {
      const t = data.team;
      if (!t) return null;
      return {
        agentUserId: 'team', agentName: 'All Agents',
        attempted: t.attempted, connected: t.connected, notConnected: t.notConnected,
        connectionRate: t.connectionRate, firstCallAt: null, lastCallAt: null,
      };
    }
    return data.me ?? data.agent ?? data.agents[0] ?? null;
  }, [data]);

  const [sortKey, setSortKey] = useState<'attempted' | 'connected' | 'connectionRate' | 'firstCallAt' | 'lastCallAt'>('attempted');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const sortedAgents = useMemo(() => {
    if (!data || data.scope !== 'team') return [];
    const arr = [...data.agents];
    arr.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'string' && typeof bv === 'string') {
        return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      const an = typeof av === 'number' ? av : 0;
      const bn = typeof bv === 'number' ? bv : 0;
      return sortDir === 'asc' ? an - bn : bn - an;
    });
    return arr;
  }, [data, sortKey, sortDir]);

  const toggleSort = (k: typeof sortKey) => {
    if (sortKey === k) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(k);
      setSortDir('desc');
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 py-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">My Reports</h1>
        <p className="mt-1 text-sm text-muted-foreground">Track your calling performance and lead dispositions from Workspace Plus.</p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:flex-wrap sm:items-end">
          <div className="min-w-[180px] flex-1">
            <p className="mb-1 text-xs font-medium text-muted-foreground">Date range</p>
            <Select value={rangeKey} onValueChange={(v: string | null) => { if (v) setRangeKey(v as PlusReportsRangeKey); }}>
              <SelectTrigger className="min-h-[44px] w-full">
                <SelectValue placeholder="Select range">{rangeLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {PLUS_REPORTS_RANGE_OPTIONS.map((o) => (
                  <SelectItem key={o.key} value={o.key}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {rangeKey === 'custom' ? (
            <>
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">From</p>
                <Input type="date" className="min-h-[44px]" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">To</p>
                <Input type="date" className="min-h-[44px]" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
              </div>
            </>
          ) : null}
          {canSeeTeam ? (
            <div className="min-w-[180px] flex-1">
              <p className="mb-1 text-xs font-medium text-muted-foreground">Agent</p>
              <Select value={agent} onValueChange={(v: string | null) => { if (v) setAgent(v); }}>
                <SelectTrigger className="min-h-[44px] w-full">
                  <SelectValue placeholder="Select agent">{agentLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Agents</SelectItem>
                  <SelectItem value="me">My Reports</SelectItem>
                  {roster.filter((r) => r.id !== 'all' && r.id !== 'me').map((r) => (
                    <SelectItem key={r.id} value={r.id}>{r.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <Button className="min-h-[44px]" variant="outline" onClick={() => void load()}>Refresh</Button>
        </CardContent>
      </Card>

      {loading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Loading reports">
          {[0, 1, 2, 3].map((i) => (
            <Card key={i}><CardContent className="p-4 sm:p-5"><div className="h-4 w-24 animate-pulse rounded bg-muted" /><div className="mt-2 h-7 w-16 animate-pulse rounded bg-muted" /></CardContent></Card>
          ))}
        </div>
      ) : error ? (
        <Card>
          <CardContent className="space-y-2 p-6 text-center">
            <p className="text-sm font-medium">Could not load reports</p>
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button className="min-h-[44px]" onClick={() => void load()}>Retry</Button>
          </CardContent>
        </Card>
      ) : !focus || (focus.attempted === 0 && (data?.scope !== 'team' || (data?.team?.attempted ?? 0) === 0)) ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard label="Total Calling Attempts" value="0" />
            <MetricCard label="Connected Calls" value="0" />
            <MetricCard label="Not Connected Calls" value="0" />
            <MetricCard label="Connection Rate" value="0%" sub="No attempts" />
          </div>
          <Card>
            <CardContent className="p-6 text-center">
              <p className="text-sm font-medium">No calling activity</p>
              <p className="mt-1 text-sm text-muted-foreground">No calling activity recorded for the selected period.</p>
            </CardContent>
          </Card>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard label="Total Calling Attempts" value={formatCount(focus.attempted)} />
            <MetricCard label="Connected Calls" value={formatCount(focus.connected)} />
            <MetricCard label="Not Connected Calls" value={formatCount(focus.notConnected)} />
            <MetricCard label="Connection Rate" value={focus.connectionRate === 0 ? '0%' : formatRate(focus.connectionRate)} sub={focus.attempted > 0 ? `${focus.connected} of ${focus.attempted}` : 'No attempts'} />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Card>
              <CardContent className="p-4 sm:p-5">
                <p className="text-[13px] font-medium text-muted-foreground">First Disposition</p>
                <p className="mt-1 text-lg font-semibold">{formatTs(focus.firstCallAt, tz, !!data?.window.singleDay)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4 sm:p-5">
                <p className="text-[13px] font-medium text-muted-foreground">Last Disposition</p>
                <p className="mt-1 text-lg font-semibold">{formatTs(focus.lastCallAt, tz, !!data?.window.singleDay)}</p>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="border-b border-border px-5 py-4">
              <CardTitle className="text-[15px]">Call Activity</CardTitle>
              <p className="mt-0.5 text-[13px] text-muted-foreground">
                {data?.window.singleDay ? 'Hourly connected vs not connected' : 'Daily connected vs not connected'} · {tz}
              </p>
            </CardHeader>
            <CardContent className="h-[280px] p-4">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data?.buckets ?? []} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                  <XAxis dataKey="bucket" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Legend />
                  <Bar dataKey="connected" name="Connected" fill="#22c55e" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="notConnected" name="Not Connected" fill="#ef4444" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>

          {data?.scope === 'team' ? (
            <Card>
              <CardHeader className="border-b border-border px-5 py-4">
                <CardTitle className="text-[15px]">Agent Performance</CardTitle>
                <p className="mt-0.5 text-[13px] text-muted-foreground">Team rate weights by totals, never by averaging rates.</p>
              </CardHeader>
              <CardContent className="overflow-x-auto p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Agent Name</TableHead>
                      <TableHead className={cn('cursor-pointer')} onClick={() => toggleSort('attempted')}>Attempted</TableHead>
                      <TableHead className={cn('cursor-pointer')} onClick={() => toggleSort('connected')}>Connected</TableHead>
                      <TableHead>Not Connected</TableHead>
                      <TableHead className={cn('cursor-pointer')} onClick={() => toggleSort('connectionRate')}>Rate</TableHead>
                      <TableHead className={cn('cursor-pointer')} onClick={() => toggleSort('firstCallAt')}>First Disposition</TableHead>
                      <TableHead className={cn('cursor-pointer')} onClick={() => toggleSort('lastCallAt')}>Last Disposition</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortedAgents.map((a) => (
                      <TableRow key={a.agentUserId}>
                        <TableCell>
                          <button
                            className="font-medium text-primary underline-offset-4 hover:underline"
                            onClick={() => setAgent(a.agentUserId)}
                          >
                            {a.agentName ?? a.agentUserId.slice(0, 8)}
                          </button>
                        </TableCell>
                        <TableCell>{formatCount(a.attempted)}</TableCell>
                        <TableCell>{formatCount(a.connected)}</TableCell>
                        <TableCell>{formatCount(a.notConnected)}</TableCell>
                        <TableCell><Badge variant="secondary">{a.connectionRate === 0 ? '0%' : formatRate(a.connectionRate)}</Badge></TableCell>
                        <TableCell className="whitespace-nowrap text-[13px]">{formatTs(a.firstCallAt, tz, !!data?.window.singleDay)}</TableCell>
                        <TableCell className="whitespace-nowrap text-[13px]">{formatTs(a.lastCallAt, tz, !!data?.window.singleDay)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}
