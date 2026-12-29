import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEventLoopLagMonitor,
  markMainLoopOperation,
  readRecentMainLoopOperations,
  resetMainLoopOperationsForTest,
} from '../eventLoopLagMonitorCore.js';

describe('eventLoopLagMonitorCore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    resetMainLoopOperationsForTest();
  });

  afterEach(() => {
    resetMainLoopOperationsForTest();
    vi.useRealTimers();
  });

  it('reports wall-clock drift and histogram lag with throttling and summary aggregation', () => {
    let now = 10_000;
    let maxNs = 0;
    let p99Ns = 0;
    const reset = vi.fn(() => {
      maxNs = 0;
      p99Ns = 0;
    });
    const disable = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn() };

    const monitor = createEventLoopLagMonitor({
      logger,
      sampleIntervalMs: 500,
      warnThresholdMs: 500,
      severeThresholdMs: 2_000,
      reportCooldownMs: 30_000,
      platform: 'win32',
      now: () => now,
      memoryUsage: () => ({ rss: 256 * 1024 * 1024, heapUsed: 64 * 1024 * 1024 }),
      createHistogram: () => ({
        enable: vi.fn(),
        disable,
        reset,
        get max() { return maxNs; },
        percentile: () => p99Ns,
      }),
    });

    markMainLoopOperation('ipc:provider:list', now);
    markMainLoopOperation('bad/path/with/pii', now);

    now += 500;
    vi.advanceTimersByTime(500);
    expect(logger.warn).not.toHaveBeenCalled();

    now += 3_600;
    maxNs = 3_120 * 1e6;
    p99Ns = 2_520 * 1e6;
    vi.advanceTimersByTime(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith(
      'main process event loop lag detected',
      expect.objectContaining({
        severity: 'severe',
        lagMs: 3100,
        driftMs: 3100,
        histogramMaxMs: 3100,
        p99Ms: 2500,
        lagEventsInWindow: 1,
        suppressedEvents: 0,
        platform: 'win32',
        rssMb: 256,
        heapUsedMb: 64,
        recentTags: ['ipc:provider:list'],
      }),
    );

    now += 1_200;
    vi.advanceTimersByTime(500);
    now += 1_500;
    vi.advanceTimersByTime(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    now += 30_500;
    vi.advanceTimersByTime(500);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(
      'main process event loop lag detected',
      expect.objectContaining({
        suppressedEvents: 2,
        lagEventsInWindow: 3,
      }),
    );

    expect(monitor.snapshot()).toMatchObject({
      running: true,
      totalLagEvents: 4,
      severeLagEvents: 2,
    });

    monitor.stop();
    expect(disable).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(monitor.snapshot().running).toBe(false);
  });

  it('includes operation tags recorded at the start of a long stall in the lag warning', () => {
    let now = 10_000;
    let maxNs = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const monitor = createEventLoopLagMonitor({
      logger,
      sampleIntervalMs: 500,
      warnThresholdMs: 500,
      severeThresholdMs: 2_000,
      reportCooldownMs: 30_000,
      platform: 'win32',
      now: () => now,
      memoryUsage: () => ({ rss: 256 * 1024 * 1024, heapUsed: 64 * 1024 * 1024 }),
      createHistogram: () => ({
        enable: vi.fn(),
        disable: vi.fn(),
        reset: () => { maxNs = 0; },
        get max() { return maxNs; },
        percentile: () => 0,
      }),
    });

    markMainLoopOperation('device-link:local-db:sessions:list', now);
    now += 31_000;
    maxNs = 31_020 * 1e6;
    vi.advanceTimersByTime(500);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith(
      'main process event loop lag detected',
      expect.objectContaining({
        severity: 'severe',
        lagMs: 31_000,
        recentTags: ['device-link:local-db:sessions:list'],
      }),
    );
    monitor.stop();
  });

  it('does not carry stale tags from a previous report window into a later isolated stall', () => {
    let now = 10_000;
    let maxNs = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const monitor = createEventLoopLagMonitor({
      logger,
      sampleIntervalMs: 500,
      warnThresholdMs: 500,
      severeThresholdMs: 2_000,
      reportCooldownMs: 30_000,
      platform: 'win32',
      now: () => now,
      memoryUsage: () => ({ rss: 256 * 1024 * 1024, heapUsed: 64 * 1024 * 1024 }),
      createHistogram: () => ({
        enable: vi.fn(),
        disable: vi.fn(),
        reset: () => { maxNs = 0; },
        get max() { return maxNs; },
        percentile: () => 0,
      }),
    });

    markMainLoopOperation('device-link:first', now);
    now = 13_000;
    maxNs = 31_020 * 1e6;
    vi.advanceTimersByTime(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith(
      'main process event loop lag detected',
      expect.objectContaining({ recentTags: ['device-link:first'] }),
    );

    markMainLoopOperation('device-link:stale-from-30m-ago', 13_100);
    for (let i = 0; i < 3_600; i += 1) {
      now += 500;
      vi.advanceTimersByTime(500);
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);

    markMainLoopOperation('device-link:second', now);
    now += 1_500;
    vi.advanceTimersByTime(500);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    const meta = logger.warn.mock.calls[1]![1] as { recentTags?: string[] };
    expect(meta.recentTags).toContain('device-link:second');
    expect(meta.recentTags).not.toContain('device-link:stale-from-30m-ago');
    monitor.stop();
  });

  it('keeps the suppressed stall sample and tags when the cooldown ends after recovery', () => {
    let now = 10_000;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const monitor = createEventLoopLagMonitor({
      logger, now: () => now,
      createHistogram: () => ({ enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), max: 0, percentile: () => 0 }),
    });
    try {
      now += 12_670;
      vi.advanceTimersByTime(500);
      markMainLoopOperation('db-rpc:query', now);
      now += 14_000;
      vi.advanceTimersByTime(500);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 32; i++) {
        markMainLoopOperation(`timer:recovered-${i}`, now);
        now += 500;
        vi.advanceTimersByTime(500);
      }
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn.mock.calls[1]![1]).toMatchObject({
        lagMs: 13_500, driftMs: 13_500, suppressedEvents: 1, recentTags: ['db-rpc:query'],
      });
    } finally {
      monitor.stop();
    }
  });

  it('reports the original Linux main-thread CPU interval even when a second freeze is logged after recovery', () => {
    let now = 10_000;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const cpu = vi.spyOn(process, 'threadCpuUsage').mockReturnValue({ user: 100_000, system: 50_000 });
    const monitor = createEventLoopLagMonitor({
      logger, platform: 'linux', now: () => now,
      createHistogram: () => ({ enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), max: 0, percentile: () => 0 }),
    });
    const tick = (elapsed: number, user: number, system: number) => {
      now += elapsed;
      cpu.mockReturnValue({ user, system });
      vi.advanceTimersByTime(500);
    };
    try {
      tick(500, 200_000, 60_000);
      markMainLoopOperation('sessions:list:preview', now);
      tick(12_670, 12_200_000, 260_000);
      expect(logger.warn.mock.calls[0]![1]).toMatchObject({
        sampleEndAtMs: 23_170, sampleElapsedMs: 12_670, mainThreadCpuMs: 12_200,
      });
      markMainLoopOperation('db-rpc:query', now);
      tick(14_000, 12_203_000, 261_000);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 32; i++) tick(500, 12_300_000, 270_000);
      expect(logger.warn.mock.calls[1]![1]).toMatchObject({
        sampleEndAtMs: 37_170, sampleElapsedMs: 14_000, mainThreadCpuMs: 4,
        lagMs: 13_500, recentTags: ['db-rpc:query'],
      });
    } finally {
      monitor.stop();
      cpu.mockRestore();
    }
  });

  it('still logs a Linux freeze if the thread CPU counter fails', () => {
    let now = 10_000;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const cpu = vi.spyOn(process, 'threadCpuUsage').mockImplementation(() => { throw new Error('unavailable'); });
    const monitor = createEventLoopLagMonitor({ logger, platform: 'linux', now: () => now });
    try {
      now += 17_160;
      vi.advanceTimersByTime(500);
      expect(logger.warn.mock.calls[0]![1]).toMatchObject({ sampleEndAtMs: now, sampleElapsedMs: 17_160 });
      expect(logger.warn.mock.calls[0]![1]).not.toHaveProperty('mainThreadCpuMs');
    } finally {
      monitor.stop();
      cpu.mockRestore();
    }
  });

  it('bounds and expires operation tags while rejecting unsafe characters', () => {
    for (let i = 0; i < 12; i += 1) {
      markMainLoopOperation(`op-${i}`, 10_000 + i * 100);
    }
    markMainLoopOperation('C:\\Users\\secret\\file.txt', 11_500);
    markMainLoopOperation('has space', 11_500);

    const recent = readRecentMainLoopOperations(12_000, 15_000);
    expect(recent).toHaveLength(8);
    expect(recent[0]).toBe('op-11');
    expect(recent.at(-1)).toBe('op-4');
    expect(readRecentMainLoopOperations(40_000, 15_000)).toEqual([]);
  });
});
