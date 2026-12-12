import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { sampleWorkerMemory, trackMemoryWorker } from '../worker-memory.js';

import { createEventLoopDelayCounters, formatMemorySample, startMemoryLog } from '../memory-log.js';

const MB = 1024 * 1024;

describe('formatMemorySample', () => {
  it('groups processes by type largest first and never includes names', () => {
    const metrics = [
      { type: 'Browser', memory: { workingSetSize: 1720 * 1024 } },
      { type: 'Tab', memory: { workingSetSize: 180 * 1024 }, name: 'Secret task title' },
      { type: 'Tab', memory: { workingSetSize: 1366 * 1024 } },
      { type: 'Utility', memory: { workingSetSize: 49 * 1024 }, serviceName: 'plugin-private-id' },
    ];
    const line = formatMemorySample(
      { rss: 1720 * MB, heapUsed: 640 * MB, heapTotal: 700 * MB, external: 85 * MB, arrayBuffers: 40 * MB },
      metrics,
      { mcpBridgeSessions: 66 },
    );
    expect(line).toBe(
      'sample main{rss=1720 heapUsed=640 heapTotal=700 external=85 arrayBuffers=40} ' +
        'processes=4 total=3315 mcpBridgeSessions=66 Browser=1720 Tab=1366,180 Utility=49 (MB)',
    );
  });
});

describe('createEventLoopDelayCounters', () => {
  it('reports whole milliseconds for the current window and starts a new one', () => {
    let resets = 0;
    const histogram = {
      percentile: (p: number) => (p === 99 ? 41_600_000 : 0),
      max: 9_871_200_000,
      reset: () => { resets += 1; },
      disable: () => true,
    };
    const counters = createEventLoopDelayCounters(histogram).counters();
    expect(counters).toEqual({ eventLoopDelayP99Ms: 42, eventLoopDelayMaxMs: 9871 });
    expect(resets).toBe(1);
    expect(formatMemorySample(
      { rss: 0, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 }, [], counters,
    )).toContain('eventLoopDelayP99Ms=42 eventLoopDelayMaxMs=9871 ');
  });
});

describe('sampleWorkerMemory', () => {
  const heap = {
    used_heap_size: 3, total_heap_size: 8, total_physical_size: 6, external_memory: 4, malloced_memory: 2,
  };

  it('aggregates matching live roles without adding heaps or buffers to RSS', async () => {
    const sources = [1, 2].map(() => Object.assign(new EventEmitter(), {
      getHeapStatistics: async () => ({ ...heap, rss: 1000, name: 'sensitive' }),
    }));
    const failed = Object.assign(new EventEmitter(), {
      getHeapStatistics: async () => { throw new Error('sensitive'); },
    });
    try {
      for (const source of sources) trackMemoryWorker('db', source, () => ({ dbRpcInFlight: 2 }));
      trackMemoryWorker('db', sources[0]);
      trackMemoryWorker('speaker', failed);
      expect(await sampleWorkerMemory(async () => ({ private: 73, shared: 34 }))).toEqual({
        trackedWorkers: 3, sampledWorkers: 2,
        dbWorkers: 2, dbSampled: 2, dbRpcInFlight: 4,
        dbHeapUsedBytes: 6, dbHeapTotalBytes: 16, dbHeapPhysicalBytes: 12, dbExternalBytes: 8,
        dbV8MallocBytes: 4, speakerWorkers: 1, processPrivateKiB: 73, processSharedKiB: 34,
      });
    } finally {
      for (const source of [...sources, failed]) source.emit('exit');
    }
    expect(await sampleWorkerMemory()).toEqual({ trackedWorkers: 0, sampledWorkers: 0 });
  });

  it('keeps a late response out of later samples and never queues another probe on a stalled worker', async () => {
    vi.useFakeTimers();
    let complete!: (result: typeof heap) => void;
    const source = Object.assign(new EventEmitter(), {
      getHeapStatistics: vi.fn(() => new Promise<typeof heap>(resolve => { complete = resolve; })),
    });
    try {
      trackMemoryWorker('cliProxy', source);
      const sample = sampleWorkerMemory();
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await sample).sampledWorkers).toBe(0);
      expect((await sampleWorkerMemory()).sampledWorkers).toBe(0);
      expect(source.getHeapStatistics).toHaveBeenCalledTimes(1);
      complete(heap);
      await vi.advanceTimersByTimeAsync(1);
      const second = sampleWorkerMemory();
      await vi.advanceTimersByTimeAsync(1);
      source.emit('exit');
      complete(heap);
      expect((await second).sampledWorkers).toBe(0);
    } finally {
      source.emit('exit');
      vi.useRealTimers();
    }
  });

  it('logs a Host sample without an Electron total and cancels late samples on shutdown', async () => {
    vi.useFakeTimers();
    const log = { info: vi.fn(), warn: vi.fn() };
    const stop = startMemoryLog({
      intervalMs: 50, memoryUsage: () => process.memoryUsage(), log,
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(log.info.mock.calls[0][0]).toContain('mainHeapPhysicalBytes=');
      expect(log.info.mock.calls[0][0]).not.toContain('processes=');
      vi.advanceTimersByTime(50);
      stop();
      await vi.advanceTimersByTimeAsync(60);
      expect(log.info).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
});
