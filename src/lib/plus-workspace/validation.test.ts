import { describe, it, expect } from 'vitest';
import { validatePlusDisposition } from '@/lib/plus-workspace/validation';

describe('plus disposition validation', () => {
  it('requires outcome', () => {
    const r = validatePlusDisposition({ outcome: null, stage: 'in_progress' });
    expect(r.ok).toBe(false);
  });
  it('requires reason for not_connected', () => {
    const r = validatePlusDisposition({ outcome: 'not_connected', stage: 'in_progress', followup_at: new Date(Date.now() + 3600000).toISOString() });
    expect(r.ok).toBe(false);
  });
  it('requires other text when Other Reason', () => {
    const r = validatePlusDisposition({
      outcome: 'not_connected',
      reason: 'Other Reason',
      other_reason: '',
      stage: 'in_progress',
      followup_at: new Date(Date.now() + 3600000).toISOString(),
    });
    expect(r.ok).toBe(false);
  });
  it('accepts valid not_connected with follow-up', () => {
    const r = validatePlusDisposition({
      outcome: 'not_connected',
      reason: 'Did not pick',
      stage: 'in_progress',
      followup_at: new Date(Date.now() + 3600000).toISOString(),
    });
    expect(r.ok).toBe(true);
  });
  it('rejects past follow-up', () => {
    const r = validatePlusDisposition({
      outcome: 'not_connected',
      reason: 'Did not pick',
      stage: 'in_progress',
      followup_at: new Date(Date.now() - 3600000).toISOString(),
    });
    expect(r.ok).toBe(false);
  });
  it('validates connected dynamic required field', () => {
    const r = validatePlusDisposition({
      outcome: 'connected',
      stage: 'in_progress',
      followup_at: new Date(Date.now() + 3600000).toISOString(),
      fields: [{ field_key: 'a', label: 'Response', field_type: 'short_text', required: true }],
      answers: {},
    });
    expect(r.ok).toBe(false);
  });
});
