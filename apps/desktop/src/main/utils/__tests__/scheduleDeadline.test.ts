import { afterEach, describe, expect, it, vi } from 'vitest';

import { scheduleUnrefDeadline, scheduleUnrefTimeout } from '../scheduleDeadline';

const MAX_TIMEOUT_MS = 2_147_483_647;
const DAY_MS = 86_400_000;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function recordDelays(spy: { mock: { calls: unknown[][] } }): number[] {
  return spy.mock.calls.map((call) => Number(call[1]));
}

describe('scheduleUnrefDeadline', () => {
  it('keeps a normal sub-limit delay unchanged and fires once at the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    try {
      scheduleUnrefDeadline(callback, Date.now() + 5_000);
      expect(recordDelays(timer)).toEqual([5_000]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(callback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
  });

  it('caps a target farther than 2^31-1 ms, re-arms with the remaining time and fires only at the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    try {
      const startedAt = Date.now();
      const deadline = startedAt + 30 * DAY_MS;
      scheduleUnrefDeadline(callback, deadline);
      expect(recordDelays(timer)).toEqual([MAX_TIMEOUT_MS]);
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
      expect(callback).not.toHaveBeenCalled();
      const remaining = deadline - Date.now();
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
      expect(recordDelays(timer).at(-1)).toBe(remaining);
      expect(recordDelays(timer).every((delay) => delay > 1)).toBe(true);
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(callback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
  });

  it('never hands Node a delay above the 32-bit limit and does not emit TimeoutOverflowWarning', () => {
    const emitWarning = vi.spyOn(process, 'emitWarning');
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const cancel = scheduleUnrefDeadline(() => {}, Date.now() + 60 * DAY_MS);
      expect(recordDelays(timer)).toEqual([MAX_TIMEOUT_MS]);
      const overflow = emitWarning.mock.calls.filter((call) => String(call[1]) === 'TimeoutOverflowWarning');
      expect(overflow).toHaveLength(0);
      cancel();
    } finally {
      timer.mockRestore();
      emitWarning.mockRestore();
    }
  });

  it('recomputes remaining time after the wall clock moves forward and back without spinning at 1 ms', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    try {
      const startedAt = Date.now();
      const deadline = startedAt + 30 * DAY_MS;
      scheduleUnrefDeadline(callback, deadline);
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
      expect(callback).not.toHaveBeenCalled();
      const afterFirstWake = recordDelays(timer).length;
      vi.setSystemTime(startedAt + 5 * DAY_MS);
      vi.setSystemTime(startedAt - 60 * DAY_MS);
      await vi.advanceTimersByTimeAsync(recordDelays(timer).at(-1)!);
      expect(callback).not.toHaveBeenCalled();
      const reArmedAfterRollback = recordDelays(timer).slice(afterFirstWake);
      expect(reArmedAfterRollback).toEqual([MAX_TIMEOUT_MS]);
      vi.setSystemTime(deadline - 1_000);
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
  });

  it('cancels a pending deadline before it fires', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const callback = vi.fn();
    const cancel = scheduleUnrefDeadline(callback, Date.now() + 10_000);
    cancel();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(callback).not.toHaveBeenCalled();
  });

  it('re-evaluates the deadline on the supplied monotonic clock regardless of wall clock changes', async () => {
    vi.useFakeTimers();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    const clock = (): number => performance.now();
    try {
      scheduleUnrefDeadline(callback, clock() + 30 * DAY_MS, clock);
      expect(recordDelays(timer)).toEqual([MAX_TIMEOUT_MS]);
      vi.setSystemTime(Date.now() - 60 * DAY_MS);
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
      expect(recordDelays(timer).at(-1)).toBe(30 * DAY_MS - MAX_TIMEOUT_MS);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });
});

describe('scheduleUnrefTimeout', () => {
  it('caps relative delays above 2^31-1 ms and completes at the requested time', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    try {
      const delay = 30 * DAY_MS;
      scheduleUnrefTimeout(callback, delay);
      expect(recordDelays(timer)).toEqual([MAX_TIMEOUT_MS]);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(callback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
  });
});
