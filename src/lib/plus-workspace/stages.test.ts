import { describe, it, expect } from 'vitest';
import { PLUS_SYSTEM_STAGES, isPlusStage } from '@/lib/plus-workspace/constants';

describe('plus stages consistency', () => {
  it('uses lowercase system stages everywhere', () => {
    expect(PLUS_SYSTEM_STAGES).toEqual(['in_progress', 'converted', 'lost']);
    expect(isPlusStage('in_progress')).toBe(true);
    expect(isPlusStage('In Progress')).toBe(false);
    expect(isPlusStage('converted')).toBe(true);
    expect(isPlusStage('lost')).toBe(true);
  });
});
