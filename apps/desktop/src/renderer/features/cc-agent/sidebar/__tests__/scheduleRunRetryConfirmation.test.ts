import { describe, expect, it, vi } from 'vitest';
import { createScheduleRunRetryConfirmation } from '../scheduleRunRetryConfirmation';

describe('sidebar schedule retry confirmation', () => {
  it('lets a user confirm a retry immediately after an unknown result', async () => {
    const retry = createScheduleRunRetryConfirmation();
    expect(retry.needsConfirmation('schedule-1')).toBe(false);
    retry.markUnknown('schedule-1');

    const ask = vi.fn().mockResolvedValue(true);
    const approval = await retry.confirm('schedule-1', ask);
    expect(approval?.isCurrent()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.needsConfirmation('schedule-2')).toBe(false);

    approval?.markResolved();
    expect(retry.needsConfirmation('schedule-1')).toBe(false);
  });

  it('allows only one confirmation and keeps the warning when the user cancels', async () => {
    const retry = createScheduleRunRetryConfirmation();
    retry.markUnknown('schedule-1');
    const decision = Promise.withResolvers<boolean>();
    const ask = vi.fn(() => decision.promise);
    const first = retry.confirm('schedule-1', ask);
    await expect(retry.confirm('schedule-1', ask)).resolves.toBeNull();
    decision.resolve(false);
    await expect(first).resolves.toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.needsConfirmation('schedule-1')).toBe(true);
  });

  it('does not let a completed retry clear a more recent unknown outcome', async () => {
    const retry = createScheduleRunRetryConfirmation();
    retry.markUnknown('schedule-1');
    const approval = await retry.confirm('schedule-1', async () => true);
    expect(approval?.isCurrent()).toBe(true);

    retry.markUnknown('schedule-1');
    expect(approval?.isCurrent()).toBe(false);
    approval?.markResolved();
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
    await expect(first).resolves.toBeNull();

    retry.markUnknown('schedule-2');
    const approved = await retry.confirm('schedule-2', async () => true);
    expect(approved?.isCurrent()).toBe(true);
    retry.clear();
    expect(approved?.isCurrent()).toBe(false);
  });
});
