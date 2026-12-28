import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { sampleWorkerMemory, trackMemoryWorker } from '../worker-memory.js';

import { createEventLoopDelayCounters, formatMemorySample, startMemoryLog } from '../memory-log.js';

const retainedHeap = vi.hoisted(() => vi.fn((): number | undefined => undefined));
vi.mock('../v8-retained-heap.js', () => ({
  readV8RetainedHeapBytes: retainedHeap,
  startV8RetainedHeapTracking: () => undefined,
}));
const v8Probe = vi.hoisted(() => ({
  getHeapStatistics: null as null | (() => unknown),
  getHeapSpaceStatistics: null as null | (() => unknown),
  getHeapCodeStatistics: null as null | (() => unknown),
}));
vi.mock('node:v8', async importOriginal => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () => (v8Probe.getHeapStatistics
      ? v8Probe.getHeapStatistics()
      : actual.getHeapStatistics()) as ReturnType<typeof actual.getHeapStatistics>,
    getHeapSpaceStatistics: () => (v8Probe.getHeapSpaceStatistics
      ? v8Probe.getHeapSpaceStatistics()
      : actual.getHeapSpaceStatistics()) as ReturnType<typeof actual.getHeapSpaceStatistics>,
    getHeapCodeStatistics: () => (v8Probe.getHeapCodeStatistics
      ? v8Probe.getHeapCodeStatistics()
      : actual.getHeapCodeStatistics()) as ReturnType<typeof actual.getHeapCodeStatistics>,
  };
});

const MB = 1024 * 1024;

function v8CodeSpaces(codeSize: number, codeUsed: number, largeSize: number, largeUsed: number) {
  return [
    { space_name: 'new_space', space_size: 64 * MB, space_used_size: 8 * MB, space_available_size: 0, physical_space_size: 64 * MB },
    { space_name: 'code_space', space_size: codeSize, space_used_size: codeUsed, space_available_size: 0, physical_space_size: codeSize },
    { space_name: 'code_large_object_space', space_size: largeSize, space_used_size: largeUsed, space_available_size: 0, physical_space_size: largeSize },
  ];
}

function sampleCounter(line: string, key: string): number | undefined {
  const match = new RegExp(` ${key}=([^ ]*)(?= )`).exec(line);
  return match ? Number(match[1]) : undefined;
}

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

describe('startMemoryLog V8 heap code statistics', () => {
  it('logs code growth and changing categories alongside existing memory-usage counters', async () => {
    vi.useFakeTimers();
    const samples = [
      {
        memory: { rss: 200 * MB, heapUsed: 100 * MB, heapTotal: 120 * MB, external: 10 * MB, arrayBuffers: 5 * MB },
        heapPhysical: 150_000_000,
        heapMalloc: 1_000_000,
        spaces: v8CodeSpaces(10 * MB, 3 * MB, 2 * MB, 1 * MB),
        code: {
          code_and_metadata_size: 1_000_000,
          bytecode_and_metadata_size: 2_000_000,
          external_script_source_size: 3_000_000,
          cpu_profiler_metadata_size: 0,
        },
      },
      {
        memory: { rss: 240 * MB, heapUsed: 110 * MB, heapTotal: 130 * MB, external: 11 * MB, arrayBuffers: 6 * MB },
        heapPhysical: 160_000_000,
        heapMalloc: 1_200_000,
        spaces: v8CodeSpaces(14 * MB, 4 * MB, 3 * MB, 1 * MB),
        code: {
          code_and_metadata_size: 1_500_000,
          bytecode_and_metadata_size: 1_800_000,
          external_script_source_size: 3_400_000,
          cpu_profiler_metadata_size: 250_000,
        },
      },
    ];
    let current = 0;
    const log = { info: vi.fn(), warn: vi.fn() };
    retainedHeap.mockReturnValueOnce(undefined).mockReturnValueOnce(90_000_000);
    v8Probe.getHeapStatistics = () => ({
      total_physical_size: samples[current].heapPhysical,
      malloced_memory: samples[current].heapMalloc,
    });
    v8Probe.getHeapSpaceStatistics = () => samples[current].spaces;
    v8Probe.getHeapCodeStatistics = () => samples[current].code;
    const stop = startMemoryLog({
      intervalMs: 50,
      memoryUsage: () => samples[current].memory,
      counters: () => ({ mcpBridgeSessions: 2 }),
      log,
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      current = 1;
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      stop();
      v8Probe.getHeapStatistics = null;
      v8Probe.getHeapSpaceStatistics = null;
      v8Probe.getHeapCodeStatistics = null;
      vi.useRealTimers();
    }
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledTimes(2);
    const [first, second] = log.info.mock.calls.map(call => call[0] as string);
    expect(first).toContain('sample main{rss=200 heapUsed=100 heapTotal=120 external=10 arrayBuffers=5}');
    expect(sampleCounter(first, 'mcpBridgeSessions')).toBe(2);
    expect(sampleCounter(first, 'mainHeapPhysicalBytes')).toBe(150_000_000);
    expect(sampleCounter(first, 'mainV8MallocBytes')).toBe(1_000_000);
    expect(sampleCounter(first, 'mainCodeSpaceUsedBytes')).toBe(4 * MB);
    expect(sampleCounter(first, 'mainCodeSpaceCommittedBytes')).toBe(12 * MB);
    expect(sampleCounter(first, 'mainV8CodeAndMetadataBytes')).toBe(1_000_000);
    expect(sampleCounter(first, 'mainV8BytecodeAndMetadataBytes')).toBe(2_000_000);
    expect(sampleCounter(first, 'mainV8ExternalScriptSourceBytes')).toBe(3_000_000);
    expect(sampleCounter(first, 'mainV8CpuProfilerMetadataBytes')).toBe(0);
    expect(first).not.toContain('processes=');

    expect(second).toContain('sample main{rss=240 heapUsed=110 heapTotal=130 external=11 arrayBuffers=6}');
    expect(first).not.toContain('mainHeapRetainedBytes=');
    expect(sampleCounter(second, 'mainHeapPhysicalBytes')).toBe(160_000_000);
    expect(sampleCounter(second, 'mainHeapRetainedBytes')).toBe(90_000_000);
    expect(sampleCounter(second, 'mainV8MallocBytes')).toBe(1_200_000);
    expect(sampleCounter(second, 'mainCodeSpaceUsedBytes')).toBe(5 * MB);
    expect(sampleCounter(second, 'mainCodeSpaceCommittedBytes')).toBe(17 * MB);
    expect(sampleCounter(second, 'mainV8CodeAndMetadataBytes')).toBe(1_500_000);
    expect(sampleCounter(second, 'mainV8BytecodeAndMetadataBytes')).toBe(1_800_000);
    expect(sampleCounter(second, 'mainV8ExternalScriptSourceBytes')).toBe(3_400_000);
    expect(sampleCounter(second, 'mainV8CpuProfilerMetadataBytes')).toBe(250_000);
  });

  it('omits missing or invalid code statistics while still logging the original sample', async () => {
    vi.useFakeTimers();
    const main = { rss: 180 * MB, heapUsed: 90 * MB, heapTotal: 100 * MB, external: 8 * MB, arrayBuffers: 4 * MB };
    const readings: Array<() => unknown> = [
      () => { throw new Error('statistics unavailable'); },
      () => ({
        code_and_metadata_size: Number.NaN,
        bytecode_and_metadata_size: -1,
        external_script_source_size: Number.POSITIVE_INFINITY,
        cpu_profiler_metadata_size: 'unknown',
      }),
      () => undefined,
      () => ({
        code_and_metadata_size: 700_000,
        bytecode_and_metadata_size: undefined,
        external_script_source_size: 1_100_000,
      }),
    ];
    let current = 0;
    const log = { info: vi.fn(), warn: vi.fn() };
    v8Probe.getHeapStatistics = () => ({ total_physical_size: 140_000_000, malloced_memory: 900_000 });
    v8Probe.getHeapSpaceStatistics = () => v8CodeSpaces(10 * MB, 3 * MB, 2 * MB, 1 * MB);
    v8Probe.getHeapCodeStatistics = () => readings[current]();
    const stop = startMemoryLog({
      intervalMs: 50,
      memoryUsage: () => main,
      getProcessMemoryInfo: async () => ({ private: 42, shared: 7 }),
      counters: () => ({ mcpBridgeSessions: 1 }),
      log,
    });
    try {
      for (let i = 0; i < readings.length; i++) {
        current = i;
        await vi.advanceTimersByTimeAsync(50);
      }
    } finally {
      stop();
      v8Probe.getHeapStatistics = null;
      v8Probe.getHeapSpaceStatistics = null;
      v8Probe.getHeapCodeStatistics = null;
      vi.useRealTimers();
    }
    expect(log.info).toHaveBeenCalledTimes(readings.length);
    const lines = log.info.mock.calls.map(call => call[0] as string);
    for (const line of lines) {
      expect(sampleCounter(line, 'mcpBridgeSessions')).toBe(1);
      expect(sampleCounter(line, 'mainHeapPhysicalBytes')).toBe(140_000_000);
      expect(sampleCounter(line, 'mainV8MallocBytes')).toBe(900_000);
      expect(sampleCounter(line, 'mainCodeSpaceUsedBytes')).toBe(4 * MB);
      expect(sampleCounter(line, 'mainCodeSpaceCommittedBytes')).toBe(12 * MB);
      expect(sampleCounter(line, 'processPrivateKiB')).toBe(42);
      expect(sampleCounter(line, 'processSharedKiB')).toBe(7);
    }
    for (const line of lines.slice(0, 3)) {
      expect(sampleCounter(line, 'mainV8CodeAndMetadataBytes')).toBeUndefined();
      expect(sampleCounter(line, 'mainV8BytecodeAndMetadataBytes')).toBeUndefined();
      expect(sampleCounter(line, 'mainV8ExternalScriptSourceBytes')).toBeUndefined();
      expect(sampleCounter(line, 'mainV8CpuProfilerMetadataBytes')).toBeUndefined();
    }
    expect(sampleCounter(lines[3], 'mainV8CodeAndMetadataBytes')).toBe(700_000);
    expect(sampleCounter(lines[3], 'mainV8BytecodeAndMetadataBytes')).toBeUndefined();
    expect(sampleCounter(lines[3], 'mainV8ExternalScriptSourceBytes')).toBe(1_100_000);
    expect(sampleCounter(lines[3], 'mainV8CpuProfilerMetadataBytes')).toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('memory sample code statistics failed', { error: 'statistics unavailable' });
  });
});
