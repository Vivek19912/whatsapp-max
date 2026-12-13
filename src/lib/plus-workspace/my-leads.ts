// Workspace Plus — My Leads category helpers (pure, no I/O)
// Categories use Workspace Plus state + disposition exclusively.
// Never reads Workspace sales fields.
//
// - new: no previous Plus disposition, not converted/lost
// - follow_up: stage in_progress, latest outcome connected, follow-up scheduled
// - not_connected: stage in_progress, latest outcome not_connected
//
// Converted / lost are excluded from all three. A lead appears in at most one.

export const MY_LEADS_CATEGORIES = ['new', 'follow_up', 'not_connected'] as const;
export type MyLeadsCategory = (typeof MY_LEADS_CATEGORIES)[number];

export function isMyLeadsCategory(v: unknown): v is MyLeadsCategory {
  return typeof v === 'string' && (MY_LEADS_CATEGORIES as readonly string[]).includes(v);
}

export function normalizeMyLeadsCategory(v: unknown): MyLeadsCategory | null {
  if (isMyLeadsCategory(v)) return v;
  // URL slugs use hyphens; internal IDs use underscores.
  if (v === 'follow-up') return 'follow_up';
  return null;
}

export function myLeadsCategorySlug(c: MyLeadsCategory): string {
  if (c === 'follow_up') return 'follow-up';
  if (c === 'not_connected') return 'not-connected';
  return 'new';
}

export function myLeadsCategoryFromSlug(slug: string | null | undefined): MyLeadsCategory | null {
  if (slug === 'new') return 'new';
  if (slug === 'follow-up' || slug === 'follow_up') return 'follow_up';
  if (slug === 'not-connected' || slug === 'not_connected') return 'not_connected';
  return null;
}

export interface MyLeadsLeadState {
  has_disposition: boolean;
  stage: string | null;
  last_outcome: string | null;
  next_followup_at: string | null;
}

export function classifyMyLeadsCategory(s: MyLeadsLeadState): MyLeadsCategory | null {
  const stage = s.stage;
  if (stage === 'converted' || stage === 'lost') return null;
  if (!s.has_disposition) return 'new';
  if (stage !== 'in_progress') return null;
  if (s.last_outcome === 'connected') {
    if (s.next_followup_at == null) return null;
    return 'follow_up';
  }
  if (s.last_outcome === 'not_connected') return 'not_connected';
  return null;
}

export const MY_LEADS_FOLLOWUP_FILTERS = ['all', 'overdue', 'today', 'upcoming'] as const;
export type MyLeadsFollowupFilter = (typeof MY_LEADS_FOLLOWUP_FILTERS)[number];

export function isMyLeadsFollowupFilter(v: unknown): v is MyLeadsFollowupFilter {
  return typeof v === 'string' && (MY_LEADS_FOLLOWUP_FILTERS as readonly string[]).includes(v);
}

export function normalizeMyLeadsFollowupFilter(v: unknown): MyLeadsFollowupFilter {
  if (isMyLeadsFollowupFilter(v)) return v;
  return 'all';
}

export function matchesFollowupFilter(
  nextFollowupAt: string | null,
  filter: MyLeadsFollowupFilter,
  nowMs: number,
  timeZone = 'UTC',
): boolean {
  if (filter === 'all') return true;
  if (nextFollowupAt == null) return false;
  const t = Date.parse(nextFollowupAt);
  if (!Number.isFinite(t)) return false;
  if (filter === 'overdue') return t < nowMs;
  // Local calendar-day boundaries in the viewer's IANA timezone
  // (mirrors get_plus_my_leads() SQL: today = [now, tomorrow 00:00 local)).
  // Falls back to UTC on invalid zones; 10-minute eligibility stays UTC.
  let tz = 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    tz = timeZone;
  } catch {
    tz = 'UTC';
  }
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = fmt.formatToParts(new Date(nowMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  const y = get('year');
  const m = get('month');
  const d = get('day');
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    const dayMs = 24 * 60 * 60 * 1000;
    const startOfTomorrowUtc = Math.floor(nowMs / dayMs) * dayMs + dayMs;
    if (filter === 'today') return t >= nowMs && t < startOfTomorrowUtc;
    return t >= startOfTomorrowUtc;
  }
  // Local midnight → UTC instant via offset lookup (DST-safe, two passes).
  const approx = Date.UTC(y, m - 1, d);
  const offsetAt = (ms: number): number => {
    const p = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(ms));
    const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? NaN);
    const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'));
    return asUtc - ms;
  };
  const approxTom = approx + 86400000;
  const firstTom = approxTom - offsetAt(approxTom + 43200000);
  const tomorrowMidnight = approxTom - offsetAt(firstTom + 43200000);
  if (filter === 'today') return t >= nowMs && t < tomorrowMidnight;
  // upcoming
  return t >= tomorrowMidnight;
}

export function isCallableInCategory(
  s: MyLeadsLeadState,
  category: MyLeadsCategory,
  nowMs: number,
  unblocked: boolean,
): boolean {
  if (!unblocked) return false;
  if (s.stage === 'converted' || s.stage === 'lost') return false;
  const EARLY_MS = 10 * 60 * 1000;
  const f = s.next_followup_at ? Date.parse(s.next_followup_at) : NaN;
  const hasFollow = Number.isFinite(f);
  const eligible = hasFollow && f <= nowMs + EARLY_MS;
  if (category === 'new') {
    if (classifyMyLeadsCategory(s) !== 'new') return false;
    // New: callable without follow-up, or with due follow-up. Far-future blocks.
    if (hasFollow && f > nowMs + EARLY_MS) return false;
    return true;
  }
  if (category === 'follow_up') {
    if (classifyMyLeadsCategory(s) !== 'follow_up') return false;
    return eligible;
  }
  // not_connected
  if (classifyMyLeadsCategory(s) !== 'not_connected') return false;
  if (!hasFollow) return false;
  return eligible;
}

export const MY_LEADS_STAGE_LABELS: Record<string, string> = {
  open: 'Open',
  in_progress: 'In Progress',
  converted: 'Converted',
  lost: 'Lost',
};

export function myLeadsStageLabel(stage: string | null, hasDisposition: boolean): string {
  if (!hasDisposition) return 'Open';
  if (stage === 'in_progress') return 'In Progress';
  if (stage === 'converted') return 'Converted';
  if (stage === 'lost') return 'Lost';
  return 'Open';
}

export function normalizeMyLeadsPage(v: unknown, fallback = 1): number {
  const n = typeof v === 'string' ? Number.parseInt(v, 10) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

export function normalizeMyLeadsPageSize(v: unknown, fallback = 50): number {
  const n = typeof v === 'string' ? Number.parseInt(v, 10) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(100, Math.max(1, Math.floor(n)));
  if (clamped === 25 || clamped === 50 || clamped === 100) return clamped;
  // Allow any 1..100 server-side, but UI offers 25/50/100.
  return clamped;
}
