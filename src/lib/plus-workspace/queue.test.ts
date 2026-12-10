import { describe, it, expect } from 'vitest';
import { orderPlusCandidates, categorizePlusLead } from '@/lib/plus-workspace/queue';

describe('plus queue priority (10m early window)', () => {
  const base = { flow_id: 'f1', stage: null as string | null, next_followup_at: null as string | null, last_outcome: null as string | null, has_disposition: false };
  it('orders overdue before new', () => {
    const now = Date.now();
    const overdue = { ...base, run_id: 'a', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now - 3600000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    const fresh = { ...base, run_id: 'b', started_at: new Date(now - 7200000).toISOString() };
    const ordered = orderPlusCandidates([fresh, overdue], ['overdue', 'due', 'new', 'retry'], now);
    expect(ordered[0].run_id).toBe('a');
  });
  it('future beyond 10m is never eligible', () => {
    const now = Date.now();
    const future = { ...base, run_id: 'f', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now + 11 * 60 * 1000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    expect(categorizePlusLead(future, now)).toBe(null);
  });
  it('eligible exactly from 10m before', () => {
    const now = Date.now();
    const at10 = { ...base, run_id: 'd', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now + 10 * 60 * 1000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    expect(categorizePlusLead(at10, now)).not.toBe(null);
    const at11 = { ...base, run_id: 'e', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now + 11 * 60 * 1000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    expect(categorizePlusLead(at11, now)).toBe(null);
    const at11am = { ...base, run_id: 'f', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now + 60 * 60 * 1000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    expect(categorizePlusLead(at11am, now)).toBe(null);
  });
  it('overdue stays eligible, new oldest first', () => {
    const now = Date.now();
    const od = { ...base, run_id: 'o', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now - 1000).toISOString(), has_disposition: true, last_outcome: 'connected' };
    expect(categorizePlusLead(od, now)).toBe('overdue');
    const a = { ...base, run_id: 'a', started_at: new Date(now - 20000).toISOString() };
    const b = { ...base, run_id: 'b', started_at: new Date(now - 10000).toISOString() };
    const ordered = orderPlusCandidates([b, a], ['new', 'overdue', 'due', 'retry'], now);
    expect(ordered[0].run_id).toBe('a');
  });
  it('retry eligible only within window', () => {
    const now = Date.now();
    const r = { ...base, run_id: 'r', started_at: new Date(now - 86400000).toISOString(), stage: 'in_progress', next_followup_at: new Date(now + 5 * 60 * 1000).toISOString(), has_disposition: true, last_outcome: 'not_connected' };
    const cat = categorizePlusLead(r, now);
    expect(['due', 'retry']).toContain(cat);
  });
});
