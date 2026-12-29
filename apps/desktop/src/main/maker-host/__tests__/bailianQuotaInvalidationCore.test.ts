import { describe, expect, it, vi } from 'vitest';
import { withBailianQuotaInvalidation } from '../provider-account-usageCore.js';

describe('Bailian quota invalidation', () => {
  it('notifies after starting personal cleanup, before it settles, exactly once', async () => {
    const order: string[] = [];
    let settle!: () => void;
    const cleaned = new Promise<{ status: 'unavailable'; error: 'unknown' }>(resolve => {
      settle = () => resolve({ status: 'unavailable', error: 'unknown' });
    });
    const result = withBailianQuotaInvalidation('disconnect', 'personal', () => 'stamp', () => {
      order.push('cleanup started');
      return cleaned;
    }, () => order.push('quota invalidated'));
    expect(order).toEqual(['cleanup started', 'quota invalidated']);
    settle();
    await expect(result).resolves.toEqual({ status: 'unavailable', error: 'unknown' });
    expect(order).toEqual(['cleanup started', 'quota invalidated']);
  });

  it('only notifies non-personal operations after a supported result', async () => {
    const invalidate = vi.fn();
    await withBailianQuotaInvalidation('disconnect', 'other', () => undefined, async () => ({ status: 'unsupported' }), invalidate);
    expect(invalidate).not.toHaveBeenCalled();
    await withBailianQuotaInvalidation('disconnect', 'coding', () => undefined, async () => {
      expect(invalidate).not.toHaveBeenCalled();
      return { status: 'unavailable', error: 'no-credentials' };
    }, invalidate);
    expect(invalidate).toHaveBeenCalledOnce();
  });
});
