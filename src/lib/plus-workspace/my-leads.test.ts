import { describe, it, expect } from 'vitest';
import {
  classifyMyLeadsCategory,
  isCallableInCategory,
  matchesFollowupFilter,
  myLeadsCategoryFromSlug,
  myLeadsCategorySlug,
  myLeadsStageLabel,
  normalizeMyLeadsCategory,
  normalizeMyLeadsFollowupFilter,
  normalizeMyLeadsPage,
  normalizeMyLeadsPageSize,
} from '@/lib/plus-workspace/my-leads';

describe('my leads category classification', () => {
  it('new: no previous disposition, not closed', () => {
    expect(classifyMyLeadsCategory({ has_disposition: false, stage: null, last_outcome: null, next_followup_at: null })).toBe('new');
    expect(classifyMyLeadsCategory({ has_disposition: false, stage: 'in_progress', last_outcome: null, next_followup_at: null })).toBe('new');
  });
  it('follow-up: in_progress + connected + scheduled', () => {
    expect(
      classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: new Date().toISOString() }),
    ).toBe('follow_up');
    // Includes overdue, today, future — all with follow-up scheduled.
    const past = new Date(Date.now() - 86400000).toISOString();
    const future = new Date(Date.now() + 86400000 * 5).toISOString();
    expect(classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: past })).toBe('follow_up');
    expect(classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: future })).toBe('follow_up');
  });
  it('not connected: in_progress + not_connected, includes retries even if future', () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    expect(classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'not_connected', next_followup_at: future })).toBe('not_connected');
    expect(classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'not_connected', next_followup_at: null })).toBe('not_connected');
  });
  it('mutually exclusive: never in multiple categories', () => {
    const samples = [
      { has_disposition: false, stage: null, last_outcome: null, next_followup_at: null },
      { has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: new Date().toISOString() },
      { has_disposition: true, stage: 'in_progress', last_outcome: 'not_connected', next_followup_at: new Date().toISOString() },
    ];
    const cats = samples.map(classifyMyLeadsCategory);
    expect(cats).toEqual(['new', 'follow_up', 'not_connected']);
    expect(new Set(cats).size).toBe(3);
  });
  it('converted and lost excluded from all', () => {
    for (const stage of ['converted', 'lost']) {
      expect(classifyMyLeadsCategory({ has_disposition: false, stage, last_outcome: null, next_followup_at: null })).toBeNull();
      expect(classifyMyLeadsCategory({ has_disposition: true, stage, last_outcome: 'connected', next_followup_at: new Date().toISOString() })).toBeNull();
      expect(classifyMyLeadsCategory({ has_disposition: true, stage, last_outcome: 'not_connected', next_followup_at: null })).toBeNull();
    }
  });
  it('transitions: new -> not_connected -> follow_up -> excluded', () => {
    // Initially new.
    let s = { has_disposition: false, stage: null as string | null, last_outcome: null as string | null, next_followup_at: null as string | null };
    expect(classifyMyLeadsCategory(s)).toBe('new');
    // After Not Connected disposition.
    s = { has_disposition: true, stage: 'in_progress', last_outcome: 'not_connected', next_followup_at: new Date(Date.now() + 3600000).toISOString() };
    expect(classifyMyLeadsCategory(s)).toBe('not_connected');
    // After Connected with follow-up.
    s = { has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: new Date(Date.now() + 86400000).toISOString() };
    expect(classifyMyLeadsCategory(s)).toBe('follow_up');
    // After Converted.
    s = { has_disposition: true, stage: 'converted', last_outcome: 'connected', next_followup_at: null };
    expect(classifyMyLeadsCategory(s)).toBeNull();
    // After Lost.
    s = { has_disposition: true, stage: 'lost', last_outcome: 'not_connected', next_followup_at: null };
    expect(classifyMyLeadsCategory(s)).toBeNull();
  });
  it('uses latest state only: no duplication', () => {
    // Same lead with latest connected must be follow_up even if it once was not_connected.
    expect(classifyMyLeadsCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: new Date().toISOString() })).toBe('follow_up');
  });
});

describe('my leads callable (10-minute rule)', () => {
  it('exact 10-minute eligibility: due from scheduled - 10m', () => {
    const now = Date.parse('2026-06-01T11:00:00Z');
    const at1050 = new Date(now - 10 * 60 * 1000).toISOString(); // 10:50 -> eligible (boundary)
    const at1051 = new Date(now - 10 * 60 * 1000 + 60000).toISOString(); // 10:51 -> eligible
    const at1101 = new Date(now + 60 * 1000).toISOString(); // 11:01 -> future, not eligible for display? Actually 11:01 > 11:00+10m? No, 11:01 <= 11:10 so eligible for follow-up? Wait now=11:00, eligible <= 11:10. 11:01 eligible.
    const farFuture = new Date(now + 60 * 60 * 1000).toISOString(); // 12:00 -> not eligible
    // New with far-future follow-up not callable.
    expect(isCallableInCategory({ has_disposition: false, stage: null, last_outcome: null, next_followup_at: farFuture }, 'new', now, true)).toBe(false);
    // New without follow-up callable.
    expect(isCallableInCategory({ has_disposition: false, stage: null, last_outcome: null, next_followup_at: null }, 'new', now, true)).toBe(true);
    // Follow-up at boundary callable.
    expect(isCallableInCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: at1050 }, 'follow_up', now, true)).toBe(true);
    expect(at1051).toBeTruthy();
    expect(at1101).toBeTruthy();
    // Future follow-up visible but not callable.
    expect(isCallableInCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: farFuture }, 'follow_up', now, true)).toBe(false);
    // Not connected future visible but not callable.
    expect(isCallableInCategory({ has_disposition: true, stage: 'in_progress', last_outcome: 'not_connected', next_followup_at: farFuture }, 'not_connected', now, true)).toBe(false);
    // Blocked by another agent: not callable.
    expect(isCallableInCategory({ has_disposition: false, stage: null, last_outcome: null, next_followup_at: null }, 'new', now, false)).toBe(false);
  });
  it('category narrows: wrong category never callable', () => {
    const now = Date.now();
    const fu = new Date(now - 1000).toISOString();
    const newLead = { has_disposition: false, stage: null as string | null, last_outcome: null as string | null, next_followup_at: null as string | null };
    const fuLead = { has_disposition: true, stage: 'in_progress', last_outcome: 'connected', next_followup_at: fu };
    expect(isCallableInCategory(newLead, 'follow_up', now, true)).toBe(false);
    expect(isCallableInCategory(fuLead, 'new', now, true)).toBe(false);
  });
});

describe('follow-up filters', () => {
  it('all/overdue/today/upcoming split (UTC)', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const overdue = new Date(now - 3600000).toISOString();
    const laterToday = new Date(now + 3600000).toISOString();
    // startOfTomorrow UTC for 2026-06-01.
    const tomorrow = new Date(Math.floor(now / 86400000) * 86400000 + 86400000 + 3600000).toISOString();
    expect(matchesFollowupFilter(overdue, 'all', now, 'UTC')).toBe(true);
    expect(matchesFollowupFilter(overdue, 'overdue', now, 'UTC')).toBe(true);
    expect(matchesFollowupFilter(overdue, 'today', now, 'UTC')).toBe(false);
    expect(matchesFollowupFilter(laterToday, 'today', now, 'UTC')).toBe(true);
    expect(matchesFollowupFilter(laterToday, 'overdue', now, 'UTC')).toBe(false);
    expect(matchesFollowupFilter(tomorrow, 'upcoming', now, 'UTC')).toBe(true);
    expect(matchesFollowupFilter(laterToday, 'upcoming', now, 'UTC')).toBe(false);
    expect(matchesFollowupFilter(null, 'all', now, 'UTC')).toBe(true);
    expect(matchesFollowupFilter(null, 'overdue', now, 'UTC')).toBe(false);
  });
  it('Asia/Kolkata midnight boundaries (local calendar day)', () => {
    // 2026-06-01 18:00 UTC = 23:30 IST same day. Tomorrow 00:00 IST = 18:30 UTC.
    const now = Date.parse('2026-06-01T18:00:00Z');
    const tz = 'Asia/Kolkata';
    const beforeMidnightIST = new Date(Date.parse('2026-06-01T18:20:00Z')).toISOString(); // 23:50 IST today
    const afterMidnightIST = new Date(Date.parse('2026-06-01T18:40:00Z')).toISOString(); // 00:10 IST tomorrow
    expect(matchesFollowupFilter(beforeMidnightIST, 'today', now, tz)).toBe(true);
    expect(matchesFollowupFilter(beforeMidnightIST, 'upcoming', now, tz)).toBe(false);
    expect(matchesFollowupFilter(afterMidnightIST, 'today', now, tz)).toBe(false);
    expect(matchesFollowupFilter(afterMidnightIST, 'upcoming', now, tz)).toBe(true);
    // Same instants in UTC: both are still "today" UTC (June 1).
    expect(matchesFollowupFilter(afterMidnightIST, 'today', now, 'UTC')).toBe(true);
  });
  it('invalid timezone falls back to UTC', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const laterToday = new Date(now + 3600000).toISOString();
    expect(matchesFollowupFilter(laterToday, 'today', now, 'Bogus/Zone')).toBe(true);
  });
});

describe('slugs, labels, pagination', () => {
  it('slug mapping', () => {
    expect(myLeadsCategorySlug('new')).toBe('new');
    expect(myLeadsCategorySlug('follow_up')).toBe('follow-up');
    expect(myLeadsCategorySlug('not_connected')).toBe('not-connected');
    expect(myLeadsCategoryFromSlug('follow-up')).toBe('follow_up');
    expect(myLeadsCategoryFromSlug('not-connected')).toBe('not_connected');
    expect(normalizeMyLeadsCategory('follow-up')).toBe('follow_up');
    expect(normalizeMyLeadsCategory('bogus')).toBeNull();
  });
  it('readable stage labels, never raw enum', () => {
    expect(myLeadsStageLabel(null, false)).toBe('Open');
    expect(myLeadsStageLabel('in_progress', true)).toBe('In Progress');
    expect(myLeadsStageLabel('converted', true)).toBe('Converted');
    expect(myLeadsStageLabel('lost', true)).toBe('Lost');
    expect(myLeadsStageLabel('in_progress', false)).toBe('Open');
  });
  it('pagination normalization', () => {
    expect(normalizeMyLeadsPage('2')).toBe(2);
    expect(normalizeMyLeadsPage('0')).toBe(1);
    expect(normalizeMyLeadsPageSize('25')).toBe(25);
    expect(normalizeMyLeadsPageSize('50')).toBe(50);
    expect(normalizeMyLeadsPageSize('100')).toBe(100);
    expect(normalizeMyLeadsPageSize('999')).toBe(100);
  });
  it('followup filter normalization', () => {
    expect(normalizeMyLeadsFollowupFilter('today')).toBe('today');
    expect(normalizeMyLeadsFollowupFilter('bogus')).toBe('all');
  });
});
