// Workspace Plus My Reports — date ranges, types, client fetch.
// Authoritative source: SUBMITTED plus_workspace_dispositions
// (Start Calling → Dispose Lead → Submit). Attempted = committed
// disposition rows; connected/not_connected split by outcome;
// rate = connected/attempted*100, 0 when attempted=0. Timestamps
// are submission times (labelled First/Last Disposition).
export type PlusReportsRangeKey =
  | 'today'
  | 'yesterday'
  | 'last7'
  | 'last30'
  | 'thisMonth'
  | 'lastMonth'
  | 'custom';

export const PLUS_REPORTS_RANGE_OPTIONS: Array<{ key: PlusReportsRangeKey; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 Days' },
  { key: 'last30', label: 'Last 30 Days' },
  { key: 'thisMonth', label: 'This Month' },
  { key: 'lastMonth', label: 'Last Month' },
  { key: 'custom', label: 'Custom Date Range' },
];

export const PLUS_REPORTS_TZ_FALLBACK = 'Asia/Kolkata';

export function resolvePlusReportsTimeZone(raw: string | null | undefined): string {
  if (!raw) return PLUS_REPORTS_TZ_FALLBACK;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: raw });
    return raw;
  } catch {
    return PLUS_REPORTS_TZ_FALLBACK;
  }
}

function tzMidnightMs(nowMs: number, daysAgo: number, tz: string): number {
  const dayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMs));
  const [y, m, d] = dayKey.split('-').map(Number);
  const approx = Date.UTC(y, m - 1, d) - daysAgo * 86_400_000;
  const offsetAt = (t: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(t));
    const g = (k: string) => Number(parts.find((x) => x.type === k)?.value ?? NaN);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - t;
  };
  return approx - offsetAt(approx + 43_200_000);
}

function tzMonthStartMs(nowMs: number, monthsAgo: number, tz: string): number {
  const key = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMs));
  const [y, m] = key.split('-').map(Number);
  let yy = y;
  let mm = m - monthsAgo;
  while (mm <= 0) { mm += 12; yy -= 1; }
  const approx = Date.UTC(yy, mm - 1, 1);
  const offsetAt = (t: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(t));
    const g = (k: string) => Number(parts.find((x) => x.type === k)?.value ?? NaN);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - t;
  };
  return approx - offsetAt(approx + 43_200_000);
}

export interface PlusReportsWindow {
  fromISO: string;
  toISO: string;
  days: number;
  singleDay: boolean;
}

/** Completed-day semantics: last7/last30 exclude today; thisMonth includes today. */
export function plusReportsWindow(
  key: PlusReportsRangeKey,
  nowMs: number,
  tz: string,
  custom?: { from: string; to: string },
): PlusReportsWindow {
  const zone = resolvePlusReportsTimeZone(tz);
  switch (key) {
    case 'today': {
      const from = tzMidnightMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(nowMs).toISOString(), days: 1, singleDay: true };
    }
    case 'yesterday': {
      const from = tzMidnightMs(nowMs, 1, zone);
      const to = tzMidnightMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(), days: 1, singleDay: true };
    }
    case 'last7': {
      const from = tzMidnightMs(nowMs, 7, zone);
      const to = tzMidnightMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(), days: 7, singleDay: false };
    }
    case 'last30': {
      const from = tzMidnightMs(nowMs, 30, zone);
      const to = tzMidnightMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(), days: 30, singleDay: false };
    }
    case 'thisMonth': {
      const from = tzMonthStartMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(nowMs).toISOString(), days: Math.max(1, Math.round((nowMs - from) / 86_400_000) + 1), singleDay: false };
    }
    case 'lastMonth': {
      const from = tzMonthStartMs(nowMs, 1, zone);
      const to = tzMonthStartMs(nowMs, 0, zone);
      return { fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(), days: Math.max(1, Math.round((to - from) / 86_400_000)), singleDay: false };
    }
    case 'custom': {
      if (!custom) throw new Error('Custom range requires from/to dates.');
      const from = Date.parse(`${custom.from}T00:00:00`);
      const to = Date.parse(`${custom.to}T00:00:00`) + 86_400_000;
      if (!Number.isFinite(from) || !Number.isFinite(to) || !(from < to)) throw new Error('Invalid custom range.');
      if ((to - from) / 86_400_000 > 366) throw new Error('Custom range too large.');
      const singleDay = to - from <= 86_400_000;
      return { fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(), days: Math.round((to - from) / 86_400_000), singleDay };
    }
  }
}

export interface PlusAgentReport {
  agentUserId: string;
  agentName: string | null;
  attempted: number;
  connected: number;
  notConnected: number;
  connectionRate: number | null;
  firstCallAt: string | null;
  lastCallAt: string | null;
}

export interface PlusReportsBucket {
  bucket: string;
  attempted: number;
  connected: number;
  notConnected: number;
}

export interface PlusReportsResponse {
  scope: 'me' | 'agent' | 'team';
  window: { from: string; to: string; tz: string; singleDay: boolean };
  me: PlusAgentReport | null;
  agent: PlusAgentReport | null;
  team: {
    attempted: number;
    connected: number;
    notConnected: number;
    connectionRate: number | null;
  } | null;
  agents: PlusAgentReport[];
  buckets: PlusReportsBucket[];
}

export function connectionRate(connected: number, attempted: number): number | null {
  if (!Number.isFinite(connected) || !Number.isFinite(attempted) || attempted <= 0) return null;
  return (connected / attempted) * 100;
}

const FETCH_TIMEOUT_MS = 15000;

export async function fetchPlusReports(
  params: { fromISO: string; toISO: string; agent: string; tz: string },
  signal?: AbortSignal,
): Promise<PlusReportsResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const q = new URLSearchParams({ from: params.fromISO, to: params.toISO, agent: params.agent, tz: params.tz });
    const res = await fetch(`/api/plus-workspace/reports?${q.toString()}`, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error((body as { error?: string } | null)?.error ?? `Reports request failed (${res.status}).`);
    }
    return (await res.json()) as PlusReportsResponse;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
