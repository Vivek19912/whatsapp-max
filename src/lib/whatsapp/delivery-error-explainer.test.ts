import { describe, expect, it } from 'vitest';
import { explainDeliveryError } from './delivery-error-explainer';

describe('explainDeliveryError', () => {
  it('explains 131049 as an engagement block with 24h guidance', () => {
    const e = explainDeliveryError(131049, 'This message was not delivered…');
    expect(e.label).toContain('131049');
    expect(e.detail).toMatch(/ecosystem engagement/i);
    expect(e.retryNote).toMatch(/24 hours/);
    expect(e.retryNote).toMatch(/Other recipients are unaffected/);
  });

  it('explains 131026 as undeliverable', () => {
    const e = explainDeliveryError(131026, 'Receiver incapable');
    expect(e.label).toContain('131026');
    expect(e.detail).toContain('Receiver incapable');
  });

  it('marks 132000 as do-not-retry', () => {
    const e = explainDeliveryError(132000, 'mismatch');
    expect(e.retryNote).toMatch(/Do not retry/);
  });

  it('falls back gracefully for unknown codes', () => {
    const e = explainDeliveryError(199999, 'Something new');
    expect(e.label).toContain('199999');
    expect(e.detail).toContain('Something new');
  });

  it('falls back gracefully with no code at all', () => {
    const e = explainDeliveryError(null, null);
    expect(e.label).toMatch(/Not delivered/);
    expect(e.detail).toBeTruthy();
    expect(e.retryNote).toBeTruthy();
  });
});
