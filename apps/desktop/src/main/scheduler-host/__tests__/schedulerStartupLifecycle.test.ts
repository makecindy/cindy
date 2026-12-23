import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Scheduler } from '@cindy/maker-scheduler';

import { createSchedulerStartupRetry, runSchedulerStartup } from '../scheduler-startup-lifecycle';
import { computeDynamicMaxConcurrentRuns } from '../index';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('runSchedulerStartup', () => {
  it('stops a startup superseded while scheduler.start is pending', async () => {
    let generation = 0;
    const startGate = deferred();
    const scheduler = {
      start: vi.fn(() => startGate.promise),
      stop: vi.fn(async () => {}),
    } as unknown as Scheduler;
    const publish = vi.fn();

    const startup = runSchedulerStartup(0, () => generation, {
      create: () => scheduler,
      publish,
    });
    generation += 1;
    startGate.resolve();

    await expect(startup).rejects.toThrow('scheduler startup superseded by reset');
    expect(scheduler.stop).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });

  it('stops a startup superseded during post-start cleanup', async () => {
    let generation = 0;
    const cleanupGate = deferred();
    const scheduler = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    } as unknown as Scheduler;
    const publish = vi.fn();

    const startup = runSchedulerStartup(0, () => generation, {
      create: () => scheduler,
      afterStart: () => cleanupGate.promise,
      publish,
    });
    await Promise.resolve();
    generation += 1;
    cleanupGate.resolve();

    await expect(startup).rejects.toThrow('scheduler startup superseded by reset');
    expect(scheduler.stop).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('createSchedulerStartupRetry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a timed-out startup after five seconds and stops after recovery', async () => {
    vi.useFakeTimers();
    const queued: Array<() => Promise<void>> = [];
    const start = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('db worker RPC timeout: op="query" id=2 exceeded 30s'))
      .mockResolvedValueOnce();
    const onError = vi.fn();
    const retry = createSchedulerStartupRetry(run => { queued.push(run); });

    await retry.start({ start, isCurrent: () => true, onError });
    expect(start).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(queued).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(queued).toHaveLength(1);
    await queued.shift()!();
    expect(start).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queued).toHaveLength(0);
    retry.cancel();
  });

  it('backs off repeated RPC timeouts up to sixty seconds', async () => {
    vi.useFakeTimers();
    const queued: Array<() => Promise<void>> = [];
    const start = vi.fn(async () => {
      throw new Error('Failed query', {
        cause: new Error('db worker RPC queue timeout: op="query" exceeded 30s'),
      });
    });
    const retry = createSchedulerStartupRetry(run => { queued.push(run); });
    await retry.start({ start, isCurrent: () => true, onError: vi.fn() });

    for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(queued).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(queued).toHaveLength(1);
      await queued.shift()!();
    }
    expect(start).toHaveBeenCalledTimes(7);
    retry.cancel();
  });

  it.each(['owner change', 'quit', 'fresh start'])('drops a queued retry after %s', async reason => {
    vi.useFakeTimers();
    const queued: Array<() => Promise<void>> = [];
    let current = true;
    const timedOut = vi.fn(async () => {
      throw new Error('wrapped', { cause: new Error('db worker RPC queue timeout: op="query"') });
    });
    const retry = createSchedulerStartupRetry(run => { queued.push(run); });
    await retry.start({ start: timedOut, isCurrent: () => current, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(5_000);
    const staleRetry = queued.shift()!;
    if (reason === 'owner change') current = false;
    if (reason === 'quit') retry.cancel();
    if (reason === 'fresh start') {
      await retry.start({ start: async () => {}, isCurrent: () => true, onError: vi.fn() });
    }
    await staleRetry();
    expect(timedOut).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports unrelated startup errors without scheduling another attempt', async () => {
    vi.useFakeTimers();
    const enqueue = vi.fn();
    const onError = vi.fn();
    const failed = vi.fn(async () => { throw new Error('database schema is invalid'); });
    const noRetry = createSchedulerStartupRetry(enqueue);
    await noRetry.start({ start: failed, isCurrent: () => true, onError });
    expect(onError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failed).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
    noRetry.cancel();
  });
});

describe('computeDynamicMaxConcurrentRuns', () => {
  const GIB = 1024 ** 3;
  const MIB = 1024 ** 2;

  it('scales Agent concurrency with RAM and CPU while keeping safe bounds and honoring overrides', () => {
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, platform: 'darwin', envOverride: '' })).toBe(8);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 24 * GIB, freeMemBytes: 4 * GIB, cpuCount: 10, platform: 'darwin', envOverride: '' })).toBe(12);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 32 * GIB, freeMemBytes: 4 * GIB, cpuCount: 12, platform: 'darwin', envOverride: '' })).toBe(14);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 1 * GIB, cpuCount: 16, platform: 'darwin', envOverride: '' })).toBe(20);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 8 * GIB, cpuCount: 6, platform: 'darwin', envOverride: '' })).toBe(12);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 128 * MIB, cpuCount: 16, platform: 'darwin', envOverride: '' })).toBe(10);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 32 * GIB, freeMemBytes: 512 * MIB, cpuCount: 12, platform: 'linux', envOverride: '' })).toBe(7);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, envOverride: '16' })).toBe(16);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, envOverride: '999' })).toBe(64);
  });
});
