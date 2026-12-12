import { describe, it, expect } from 'vitest';
import { plusCampaignDisplayName } from '@/components/plus-workspace/plus-campaigns-modal';

/**
 * Mirrors get_plus_campaign_stats() bucketing (migration 200):
 * priority Closed > In Progress (not closed + has disposition) >
 * Open (not closed + no disposition). The SQL is the source of truth;
 * these pins guard the intended semantics.
 */
type StatRow = { hasDisposition: boolean; stage: string | null };
function classifyForStats(row: StatRow): 'open' | 'in_progress' | 'closed' {
  if (row.stage === 'converted' || row.stage === 'lost') return 'closed';
  if (row.hasDisposition) return 'in_progress';
  return 'open';
}

/**
 * Mirrors the migration 200 callable filter, which reproduces the
 * queue's eligibility + ranking exactly: new leads need no follow-up;
 * processed leads need a due follow-up (10-minute early window).
 */
function isCallableForStats(row: StatRow & { followupDue: boolean; hasFollowup: boolean; unblocked: boolean }): boolean {
  if (row.stage === 'converted' || row.stage === 'lost') return false;
  if (!row.unblocked) return false;
  if (!row.hasDisposition) return !row.hasFollowup || row.followupDue;
  return row.hasFollowup && row.followupDue;
}

describe('plus campaign display name', () => {
  it('strips the redundant Meta Lead Ads prefix like the Workspace trigger', () => {
    expect(plusCampaignDisplayName('Meta Lead Ads · Kashmir')).toBe('Kashmir');
    expect(plusCampaignDisplayName('Meta Lead Ads·Kashmir')).toBe('Kashmir');
    expect(plusCampaignDisplayName('Kashmir')).toBe('Kashmir');
  });
  it('falls back for missing names without surfacing null', () => {
    expect(plusCampaignDisplayName(null)).toBe('Untitled Campaign');
    expect(plusCampaignDisplayName('   ')).toBe('Untitled Campaign');
  });
});

describe('plus campaign stats invariant', () => {
  it('total = open + in_progress + closed with no double counting', () => {
    const rows: StatRow[] = [
      { hasDisposition: false, stage: null }, // open (new lead, no state)
      { hasDisposition: true, stage: 'in_progress' }, // in progress (incl. pending follow-ups / not-connected retries)
      { hasDisposition: true, stage: 'converted' },
      { hasDisposition: true, stage: 'lost' },
    ];
    const buckets = rows.map(classifyForStats);
    expect(buckets).toEqual(['open', 'in_progress', 'closed', 'closed']);
    const total = rows.length;
    const open = buckets.filter((b) => b === 'open').length;
    const inProgress = buckets.filter((b) => b === 'in_progress').length;
    const closed = buckets.filter((b) => b === 'closed').length;
    expect(open + inProgress + closed).toBe(total);
    // Multi-disposition leads classify once (latest state only).
    expect(classifyForStats({ hasDisposition: true, stage: 'in_progress' })).toBe('in_progress');
  });
  it('closed wins over every inconsistent state (exactly one bucket)', () => {
    // Orphan/legacy rows must never be counted twice.
    expect(classifyForStats({ hasDisposition: false, stage: 'converted' })).toBe('closed');
    expect(classifyForStats({ hasDisposition: false, stage: 'lost' })).toBe('closed');
    expect(classifyForStats({ hasDisposition: true, stage: null })).toBe('in_progress');
    expect(classifyForStats({ hasDisposition: false, stage: null })).toBe('open');
    expect(classifyForStats({ hasDisposition: false, stage: 'in_progress' })).toBe('open');
  });
  it('callable matches queue eligibility: processed leads need a due follow-up', () => {
    const due = { followupDue: true, hasFollowup: true, unblocked: true };
    const future = { followupDue: false, hasFollowup: true, unblocked: true };
    // New leads: callable without a follow-up, or with a due one.
    expect(isCallableForStats({ hasDisposition: false, stage: null, ...due })).toBe(true);
    expect(isCallableForStats({ hasDisposition: false, stage: null, followupDue: false, hasFollowup: false, unblocked: true })).toBe(true);
    // New lead with a far-future follow-up is counted but not callable.
    expect(isCallableForStats({ hasDisposition: false, stage: null, ...future })).toBe(false);
    // Processed lead with NO follow-up is counted but never callable (queue drops it in ranking).
    expect(isCallableForStats({ hasDisposition: true, stage: 'in_progress', followupDue: false, hasFollowup: false, unblocked: true })).toBe(false);
    // Processed lead with due follow-up is callable.
    expect(isCallableForStats({ hasDisposition: true, stage: 'in_progress', ...due })).toBe(true);
    // Closed stages are never callable.
    for (const stage of ['converted', 'lost'] as const) {
      expect(isCallableForStats({ hasDisposition: true, stage, ...due })).toBe(false);
    }
    // Blocked by another agent's reservation: not callable.
    expect(isCallableForStats({ hasDisposition: false, stage: null, followupDue: true, hasFollowup: false, unblocked: false })).toBe(false);
  });
});

describe('plus campaign scope narrowing (mirror of route + RPC rule)', () => {
  // Caller parameters may narrow the saved scope, never expand it.
  function effectiveRestricted(derived: boolean, caller: boolean | null | undefined): boolean {
    return derived || (caller ?? false);
  }
  it('caller p_restricted can narrow but never widen', () => {
    expect(effectiveRestricted(true, false)).toBe(true); // restricted agent passing false stays restricted
    expect(effectiveRestricted(true, true)).toBe(true);
    expect(effectiveRestricted(false, true)).toBe(true); // owner passing true narrows (allowed)
    expect(effectiveRestricted(false, false)).toBe(false);
    expect(effectiveRestricted(false, null)).toBe(false);
  });
  it('campaign intersection outside the saved scope matches nothing', () => {
    const saved = ['a', 'b'];
    const caller = ['c'];
    const intersection = caller.filter((x) => saved.includes(x));
    expect(intersection).toEqual([]); // empty => matches no rows (fail closed)
    const within = ['b'].filter((x) => saved.includes(x));
    expect(within).toEqual(['b']);
  });
  it('effective cutoff is never older (wider) than the saved scope', () => {
    const saved = Date.parse('2026-11-01T00:00:00Z');
    const callerOlder = Date.parse('2026-01-01T00:00:00Z');
    expect(Math.max(saved, callerOlder)).toBe(saved);
  });
});
