import { describe, expect, it, vi } from 'vitest';
import type { Scheduler } from '@cindy/maker-scheduler';

import { runSchedulerStartup } from '../scheduler-startup-lifecycle';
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

describe('computeDynamicMaxConcurrentRuns', () => {
  const GIB = 1024 ** 3;
  const MIB = 1024 ** 2;

  it('scales Agent concurrency with RAM and CPU while keeping safe bounds and honoring overrides', () => {
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, platform: 'darwin', envOverride: '' })).toBe(8);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 24 * GIB, freeMemBytes: 4 * GIB, cpuCount: 10, platform: 'darwin', envOverride: '' })).toBe(12);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 32 * GIB, freeMemBytes: 4 * GIB, cpuCount: 12, platform: 'darwin', envOverride: '' })).toBe(14);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 1 * GIB, cpuCount: 16, platform: 'darwin', envOverride: '' })).toBe(20);
    // Low CPU count still caps appropriately without dropping below 8.
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 8 * GIB, cpuCount: 6, platform: 'darwin', envOverride: '' })).toBe(12);
    // Severe OOM cliff triggers backpressure on macOS; soft <1GiB & <5% triggers on Linux.
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 64 * GIB, freeMemBytes: 128 * MIB, cpuCount: 16, platform: 'darwin', envOverride: '' })).toBe(10);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 32 * GIB, freeMemBytes: 512 * MIB, cpuCount: 12, platform: 'linux', envOverride: '' })).toBe(7);
    // Env override takes precedence and clamps to [1, 64].
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, envOverride: '16' })).toBe(16);
    expect(computeDynamicMaxConcurrentRuns({ totalMemBytes: 16 * GIB, freeMemBytes: 4 * GIB, cpuCount: 8, envOverride: '999' })).toBe(64);
  });
});
