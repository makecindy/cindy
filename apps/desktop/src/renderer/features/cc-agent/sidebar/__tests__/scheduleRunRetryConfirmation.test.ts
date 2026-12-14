import { describe, expect, it, vi } from 'vitest';
import { createScheduleRunRetryConfirmation } from '../scheduleRunRetryConfirmation';

describe('sidebar schedule retry confirmation', () => {
  it('lets a user confirm a retry immediately after an unknown result', async () => {
    const retry = createScheduleRunRetryConfirmation();
    expect(retry.needsConfirmation('schedule-1')).toBe(false);
    retry.markUnknown('schedule-1');

    const ask = vi.fn().mockResolvedValue(true);
    await expect(retry.confirm('schedule-1', ask)).resolves.toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.needsConfirmation('schedule-2')).toBe(false);

    retry.markResolved('schedule-1');
    expect(retry.needsConfirmation('schedule-1')).toBe(false);
  });

  it('allows only one confirmation and keeps the warning when the user cancels', async () => {
    const retry = createScheduleRunRetryConfirmation();
    retry.markUnknown('schedule-1');
    const decision = Promise.withResolvers<boolean>();
    const ask = vi.fn(() => decision.promise);
    const first = retry.confirm('schedule-1', ask);
    await expect(retry.confirm('schedule-1', ask)).resolves.toBe(false);
    decision.resolve(false);
    await expect(first).resolves.toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.needsConfirmation('schedule-1')).toBe(true);
  });

  it('invalidates a confirmation when the account or sidebar is torn down', async () => {
    const retry = createScheduleRunRetryConfirmation();
    retry.markUnknown('schedule-1');
    const decision = Promise.withResolvers<boolean>();
    const ask = vi.fn((_signal: AbortSignal) => decision.promise);
    const first = retry.confirm('schedule-1', ask);

    retry.clear();
    expect(ask.mock.calls[0][0].aborted).toBe(true);
    expect(retry.needsConfirmation('schedule-1')).toBe(false);
    decision.resolve(true);
    await expect(first).resolves.toBe(false);
  });
});
