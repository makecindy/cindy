import { channel } from 'node:diagnostics_channel';
import type { PerformanceObserver, PerformanceObserverEntryList } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEventLoopLagMonitor,
  createPerformanceGcSource,
  MAX_PENDING_GC_PAUSES,
  markMainLoopOperation,
  measureProcessQuery,
  readRecentMainLoopOperations,
  resetMainLoopOperationsForTest,
  type EventLoopLagMonitorOptions,
  type GcPause,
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

  describe('stall attribution', () => {
    const idleHistogram = () => ({ enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), max: 0, percentile: () => 0 });

    function startMonitor(overrides: Partial<EventLoopLagMonitorOptions> = {}) {
      const clock = { now: 10_000 };
      const logger = { info: vi.fn(), warn: vi.fn() };
      const monitor = createEventLoopLagMonitor({
        logger,
        platform: 'darwin',
        now: () => clock.now,
        monotonicNow: () => clock.now,
        createHistogram: idleHistogram,
        createGcSource: () => ({ drain: () => [], stop: vi.fn() }),
        ...overrides,
      });
      const tick = (elapsedMs: number) => {
        clock.now += elapsedMs;
        vi.advanceTimersByTime(500);
      };
      return { clock, logger, monitor, tick };
    }

    it('separates a busy macOS main thread from one that is only waiting', () => {
      const cpu = vi.spyOn(process, 'threadCpuUsage').mockReturnValue({ user: 0, system: 0 });
      const { logger, monitor, tick } = startMonitor({ reportCooldownMs: 500 });
      try {
        cpu.mockReturnValue({ user: 9_000_000, system: 500_000 });
        tick(10_000);
        cpu.mockReturnValue({ user: 9_003_000, system: 501_000 });
        tick(34_000);
        expect(logger.warn.mock.calls[0]![1]).toMatchObject({ sampleElapsedMs: 10_000, mainThreadCpuMs: 9_500 });
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({ sampleElapsedMs: 34_000, mainThreadCpuMs: 4 });
      } finally {
        monitor.stop();
        cpu.mockRestore();
      }
    });

    it('logs garbage collection that is only delivered after the stalled sample was reported', () => {
      let pending: GcPause[] = [];
      const { logger, monitor, tick } = startMonitor({
        createGcSource: () => ({
          drain: () => {
            const drained = pending;
            pending = [];
            return drained;
          },
          stop: vi.fn(),
        }),
      });
      try {
        pending = [{ startTime: 10_100, duration: 200, major: false }];
        tick(8_000);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn.mock.calls[0]![1]).not.toHaveProperty('gcMs');

        pending = [
          { startTime: 11_000, duration: 6_500, major: true },
          { startTime: 18_100, duration: 300, major: false },
        ];
        tick(500);
        expect(logger.info).toHaveBeenCalledTimes(1);
        expect(logger.info).toHaveBeenCalledWith('main process event loop lag gc detail', {
          sampleEndAtMs: 18_000, lagMs: 7_500, gcMs: 6_700, majorGcMs: 6_500, maxGcMs: 6_500,
        });
      } finally {
        monitor.stop();
      }
    });

    it('puts garbage collection in the warning itself when that stall is reported after the cooldown', () => {
      let pending: GcPause[] = [];
      const { logger, monitor, tick } = startMonitor({
        createGcSource: () => ({
          drain: () => {
            const drained = pending;
            pending = [];
            return drained;
          },
          stop: vi.fn(),
        }),
      });
      try {
        tick(3_000);
        tick(6_000);
        pending = [{ startTime: 14_000, duration: 4_000, major: true }];
        for (let i = 0; i < 60; i += 1) tick(500);
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({
          sampleEndAtMs: 19_000, gcMs: 4_000, majorGcMs: 4_000, maxGcMs: 4_000,
        });
        expect(logger.info).toHaveBeenCalledTimes(1);
        expect(logger.info.mock.calls[0]![1]).toMatchObject({ sampleEndAtMs: 13_000, gcMs: 0 });
      } finally {
        monitor.stop();
      }
    });

    it('reports how long the stalled sample spent starting and querying processes', () => {
      const { clock, logger, monitor, tick } = startMonitor({ reportCooldownMs: 500 });
      try {
        channel('tracing:child_process.spawn:start').publish({});
        clock.now += 2_400;
        channel('tracing:child_process.spawn:end').publish({});
        expect(measureProcessQuery(() => {
          clock.now += 1_100;
          return 'row';
        }, () => clock.now)).toBe('row');
        tick(0);
        expect(logger.warn.mock.calls[0]![1]).toMatchObject({ spawnMs: 2_400, processQueryMs: 1_100 });
        tick(3_000);
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({ spawnMs: 0, processQueryMs: 0 });
      } finally {
        monitor.stop();
      }
      expect(channel('tracing:child_process.spawn:start').hasSubscribers).toBe(false);
      expect(channel('tracing:child_process.spawn:end').hasSubscribers).toBe(false);
      expect(channel('tracing:child_process.spawn:error').hasSubscribers).toBe(false);
    });

    it.each([
      ['creating the garbage collection source', {
        createGcSource: () => { throw new Error('gc source'); },
      }],
      ['reading and stopping the garbage collection source', {
        createGcSource: () => ({
          drain: () => { throw new Error('gc drain'); },
          stop: () => { throw new Error('gc stop'); },
        }),
      }],
      ['the monotonic clock', {
        monotonicNow: () => { throw new Error('clock'); },
      }],
    ] satisfies Array<[string, Partial<EventLoopLagMonitorOptions>]>)(
      'still reports every stall when %s fails',
      (_name, overrides) => {
        const { logger, monitor, tick } = startMonitor({ reportCooldownMs: 500, ...overrides });
        tick(7_000);
        channel('tracing:child_process.spawn:start').publish({});
        channel('tracing:child_process.spawn:end').publish({});
        tick(4_000);
        expect(logger.warn.mock.calls.map((call) => call[1])).toEqual([
          expect.objectContaining({ severity: 'severe', lagMs: 6_500, sampleEndAtMs: 17_000 }),
          expect.objectContaining({ severity: 'severe', lagMs: 3_500, sampleEndAtMs: 21_000 }),
        ]);
        for (const [, meta] of logger.warn.mock.calls) expect(meta).not.toHaveProperty('gcMs');
        if ('monotonicNow' in overrides) expect(logger.warn.mock.calls[1]![1]).not.toHaveProperty('spawnMs');
        const reported = [...logger.warn.mock.calls, ...logger.info.mock.calls]
          .flatMap(([, meta]) => (meta as { failedDiagnostics?: string[] }).failedDiagnostics ?? []);
        expect(reported).toContain('gc');
        expect(() => monitor.stop()).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('adds garbage collection for a shorter stall that was reported immediately', () => {
      let pending: GcPause[] = [];
      const { logger, monitor, tick } = startMonitor({
        createGcSource: () => ({ drain: () => pending.splice(0), stop: vi.fn() }),
      });
      try {
        tick(1_500);
        pending = [{ startTime: 10_200, duration: 900, major: true }];
        tick(500);
        expect(logger.warn.mock.calls[0]![1]).toMatchObject({ severity: 'warn', lagMs: 1_000 });
        expect(logger.info.mock.calls[0]![1]).toMatchObject({ sampleEndAtMs: 11_500, gcMs: 900 });
      } finally {
        monitor.stop();
      }
    });

    it('omits a wait that could not be timed and reports it again in the next sample', () => {
      const { clock, logger, monitor, tick } = startMonitor({ reportCooldownMs: 500 });
      const query = (elapsedMs: number, monotonicNow: () => number) => measureProcessQuery(() => {
        clock.now += elapsedMs;
      }, monotonicNow);
      try {
        query(1_000, () => clock.now);
        query(1_000, () => { throw new Error('clock'); });
        tick(1_000);
        query(2_000, () => clock.now);
        tick(1_000);
        expect(logger.warn.mock.calls[0]![1]).not.toHaveProperty('processQueryMs');
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({ processQueryMs: 2_000 });
      } finally {
        monitor.stop();
      }
    });

    it('keeps observer failures inside the garbage collection source and marks that batch unknown', () => {
      let deliver: (readEntries: () => unknown[]) => void = () => {};
      let takeRecords = (): unknown[] => [];
      class FakeObserver {
        constructor(callback: (list: PerformanceObserverEntryList) => void) {
          deliver = (getEntries) => callback({ getEntries } as unknown as PerformanceObserverEntryList);
        }
        observe() {}
        disconnect() {}
        takeRecords() { return takeRecords(); }
      }
      const source = createPerformanceGcSource(FakeObserver as unknown as typeof PerformanceObserver);
      const entry = { startTime: 1, duration: 2, detail: { kind: 1 } };
      const fail = () => { throw new Error('entries'); };

      expect(() => deliver(fail)).not.toThrow();
      deliver(() => [entry]);
      expect(source.drain()).toBeUndefined();

      deliver(() => [entry]);
      expect(source.drain()).toEqual([{ startTime: 1, duration: 2, major: false }]);

      deliver(() => [entry]);
      takeRecords = fail;
      expect(source.drain()).toBeUndefined();
      takeRecords = () => [];
      expect(source.drain()).toEqual([]);
    });

    it('still warns without memory figures when reading memory fails', () => {
      const { logger, monitor, tick } = startMonitor({
        memoryUsage: () => { throw new Error('memory'); },
      });
      try {
        tick(7_000);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const meta = logger.warn.mock.calls[0]![1];
        expect(meta).toMatchObject({ severity: 'severe', lagMs: 6_500, failedDiagnostics: ['memory'] });
        expect(meta).not.toHaveProperty('rssMb');
        expect(meta).not.toHaveProperty('heapUsedMb');
      } finally {
        monitor.stop();
      }
    });

    it('does not mention failures when every diagnostic worked', () => {
      const { logger, monitor, tick } = startMonitor();
      try {
        tick(7_000);
        tick(500);
        expect(logger.warn.mock.calls[0]![1]).not.toHaveProperty('failedDiagnostics');
        expect(logger.info.mock.calls[0]![1]).not.toHaveProperty('failedDiagnostics');
      } finally {
        monitor.stop();
      }
    });

    it('times a spawn that fails and recovers after a spawn that could not be timed', () => {
      const clock = { now: 10_000, broken: false };
      const { logger, monitor, tick } = startMonitor({
        reportCooldownMs: 500,
        now: () => clock.now,
        monotonicNow: () => {
          if (clock.broken) throw new Error('clock');
          return clock.now;
        },
      });
      const spawn = (elapsedMs: number, outcome: 'end' | 'error') => {
        channel('tracing:child_process.spawn:start').publish({});
        clock.now += elapsedMs;
        channel(`tracing:child_process.spawn:${outcome}`).publish({});
      };
      try {
        clock.broken = true;
        spawn(2_000, 'end');
        clock.broken = false;
        tick(0);
        spawn(3_000, 'error');
        tick(0);
        expect(logger.warn.mock.calls[0]![1]).not.toHaveProperty('spawnMs');
        expect(logger.warn.mock.calls[0]![1]).toMatchObject({ failedDiagnostics: ['spawn'] });
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({ spawnMs: 3_000 });
      } finally {
        monitor.stop();
      }
    });

    it('replaces a shorter stall inside the cooldown without mixing their garbage collection', () => {
      let pending: GcPause[] = [];
      const { logger, monitor, tick } = startMonitor({
        createGcSource: () => ({ drain: () => pending.splice(0), stop: vi.fn() }),
      });
      try {
        tick(3_000);
        tick(4_000);
        pending = [{ startTime: 14_000, duration: 1_000, major: true }];
        tick(8_000);
        pending = [{ startTime: 18_000, duration: 5_000, major: true }];
        for (let i = 0; i < 60; i += 1) tick(500);
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({
          sampleEndAtMs: 25_000, lagMs: 7_500, gcMs: 5_000, maxGcMs: 5_000,
        });
        expect(logger.info).toHaveBeenCalledTimes(1);
      } finally {
        monitor.stop();
      }
    });

    it('treats an overflowing garbage collection batch as unknown instead of reporting part of it', () => {
      let records: unknown[] = [];
      class FakeObserver {
        observe() {}
        disconnect() {}
        takeRecords() { return records; }
      }
      const source = createPerformanceGcSource(FakeObserver as unknown as typeof PerformanceObserver);
      const entry = { startTime: 1, duration: 2, detail: { kind: 1 } };
      records = new Array(MAX_PENDING_GC_PAUSES).fill(entry);
      expect(source.drain()).toHaveLength(MAX_PENDING_GC_PAUSES);
      records = new Array(MAX_PENDING_GC_PAUSES + 1).fill(entry);
      expect(source.drain()).toBeUndefined();
      records = [entry];
      expect(source.drain()).toHaveLength(1);
    });

    it.each(['win32', 'linux'] as const)('omits process query time on %s without calling it a failure', (platform) => {
      const { clock, logger, monitor, tick } = startMonitor({ platform });
      try {
        measureProcessQuery(() => { clock.now += 3_000; }, () => clock.now);
        tick(0);
        const meta = logger.warn.mock.calls[0]![1];
        expect(meta).not.toHaveProperty('processQueryMs');
        expect(meta).not.toHaveProperty('failedDiagnostics');
      } finally {
        monitor.stop();
      }
    });

    it('marks a failing main-thread CPU counter and omits an unsupported one', () => {
      const cpu = vi.spyOn(process, 'threadCpuUsage').mockImplementation(() => { throw new Error('unavailable'); });
      const failing = startMonitor();
      const unsupported = startMonitor({ platform: 'win32' });
      try {
        failing.tick(3_000);
        unsupported.tick(3_000);
        const failedMeta = failing.logger.warn.mock.calls[0]![1];
        expect(failedMeta).toMatchObject({ lagMs: 2_500, failedDiagnostics: ['mainThreadCpu'] });
        expect(failedMeta).not.toHaveProperty('mainThreadCpuMs');
        const unsupportedMeta = unsupported.logger.warn.mock.calls[0]![1];
        expect(unsupportedMeta).not.toHaveProperty('mainThreadCpuMs');
        expect(unsupportedMeta).not.toHaveProperty('failedDiagnostics');
      } finally {
        failing.monitor.stop();
        unsupported.monitor.stop();
        cpu.mockRestore();
      }
    });

    it('omits spawn time without calling it a failure when the runtime never traces spawns', () => {
      const { logger, monitor, tick } = startMonitor();
      try {
        tick(3_000);
        const meta = logger.warn.mock.calls[0]![1];
        expect(meta).not.toHaveProperty('spawnMs');
        expect(meta).not.toHaveProperty('failedDiagnostics');
      } finally {
        monitor.stop();
      }
    });

    it('keeps spawn timing separate between two monitors', () => {
      const broken = startMonitor({ monotonicNow: () => { throw new Error('clock'); } });
      const healthy = startMonitor();
      try {
        channel('tracing:child_process.spawn:start').publish({});
        healthy.clock.now += 2_500;
        channel('tracing:child_process.spawn:end').publish({});
        const late = startMonitor();
        try {
          broken.clock.now += 3_000;
          late.clock.now += 3_000;
          healthy.tick(0);
          expect(healthy.logger.warn.mock.calls[0]![1]).toMatchObject({ spawnMs: 2_500 });
          expect(healthy.logger.warn.mock.calls[0]![1]).not.toHaveProperty('failedDiagnostics');
          expect(broken.logger.warn.mock.calls[0]![1]).not.toHaveProperty('spawnMs');
          expect(broken.logger.warn.mock.calls[0]![1].failedDiagnostics).toContain('spawn');
          expect(late.logger.warn.mock.calls[0]![1]).not.toHaveProperty('spawnMs');
        } finally {
          late.monitor.stop();
        }
      } finally {
        healthy.monitor.stop();
        broken.monitor.stop();
      }
    });

    describe('spawn trace subscriptions', () => {
      const start = channel('tracing:child_process.spawn:start');
      const end = channel('tracing:child_process.spawn:end');
      const error = channel('tracing:child_process.spawn:error');

      afterEach(() => {
        Reflect.deleteProperty(end, 'subscribe');
        Reflect.deleteProperty(start, 'unsubscribe');
      });

      it('still warns, omits spawn time and leaves nothing subscribed when subscribing fails', () => {
        Object.defineProperty(end, 'subscribe', {
          configurable: true,
          value: () => { throw new Error('subscribe'); },
        });
        const { logger, monitor, tick } = startMonitor();
        try {
          expect([start, end, error].map((item) => item.hasSubscribers)).toEqual([false, false, false]);
          tick(3_000);
          const meta = logger.warn.mock.calls[0]![1];
          expect(meta).toMatchObject({ lagMs: 2_500, failedDiagnostics: ['spawn'] });
          expect(meta).not.toHaveProperty('spawnMs');
        } finally {
          monitor.stop();
        }
      });

      it('finishes stopping when one unsubscribe fails', () => {
        const { monitor } = startMonitor();
        const unsubscribe = start.unsubscribe.bind(start);
        Object.defineProperty(start, 'unsubscribe', {
          configurable: true,
          value: (listener: Parameters<typeof unsubscribe>[0]) => {
            unsubscribe(listener);
            throw new Error('unsubscribe');
          },
        });
        expect(() => monitor.stop()).not.toThrow();
        expect([start, end, error].map((item) => item.hasSubscribers)).toEqual([false, false, false]);
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it('starts a fresh report window when writing a warning fails', () => {
      const logger = {
        info: vi.fn(),
        warn: vi.fn().mockImplementationOnce(() => { throw new Error('log stream'); }),
      };
      const { monitor, tick } = startMonitor({ logger, reportCooldownMs: 500 });
      try {
        expect(() => tick(7_000)).not.toThrow();
        tick(4_000);
        expect(logger.info).not.toHaveBeenCalled();
        expect(logger.warn.mock.calls[1]![1]).toMatchObject({ lagMs: 3_500, lagEventsInWindow: 1 });
      } finally {
        monitor.stop();
      }
    });

    it('keeps monitoring when writing the garbage collection detail fails', () => {
      const logger = { info: vi.fn(() => { throw new Error('log stream'); }), warn: vi.fn() };
      const { monitor, tick } = startMonitor({ logger, reportCooldownMs: 500 });
      try {
        tick(7_000);
        tick(4_000);
        expect(logger.info).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledTimes(2);
      } finally {
        monitor.stop();
      }
    });

    it('returns the process query result and its original error when timing fails', () => {
      const brokenClock = () => { throw new Error('clock'); };
      const failure = new Error('ps exited');
      expect(measureProcessQuery(() => 'row', brokenClock)).toBe('row');
      for (const clock of [brokenClock, undefined]) {
        let thrown: unknown;
        try {
          measureProcessQuery(() => { throw failure; }, clock);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBe(failure);
      }
    });
  });
});
