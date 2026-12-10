import { describe, it, expect } from 'vitest';
import { isPlusQueueDebug, resolveEmptyReason } from '@/lib/plus-workspace/queue-debug';

describe('plus queue debug flag', () => {
  it('is disabled unless the env var is exactly "true"', () => {
    expect(isPlusQueueDebug({})).toBe(false);
    expect(isPlusQueueDebug({ PLUS_QUEUE_DEBUG: undefined })).toBe(false);
    expect(isPlusQueueDebug({ PLUS_QUEUE_DEBUG: '' })).toBe(false);
    expect(isPlusQueueDebug({ PLUS_QUEUE_DEBUG: 'false' })).toBe(false);
    expect(isPlusQueueDebug({ PLUS_QUEUE_DEBUG: '1' })).toBe(false);
    expect(isPlusQueueDebug({ PLUS_QUEUE_DEBUG: 'true' })).toBe(true);
  });
});

describe('plus queue empty reason', () => {
  it('reports scope block first', () => {
    expect(resolveEmptyReason({ scopeBlocked: true, orderedCount: 5 })).toBe('no-eligible-scope');
  });
  it('reports no candidates when nothing was categorized', () => {
    expect(resolveEmptyReason({ scopeBlocked: false, orderedCount: 0 })).toBe('no-candidates');
  });
  it('reports unclaimed/unreadable when candidates existed but none was returned', () => {
    expect(resolveEmptyReason({ scopeBlocked: false, orderedCount: 18 })).toBe('all-unclaimed-or-unreadable');
  });
});
