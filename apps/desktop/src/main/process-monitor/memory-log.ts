import { getHeapStatistics } from 'node:v8';
import { readV8CodeSpace, readV8HeapCodeStatistics } from './v8-code-space.js';
import { readV8RetainedHeapBytes, startV8RetainedHeapTracking } from './v8-retained-heap.js';
import { sampleWorkerMemory } from './worker-memory.js';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';

export interface MemoryLogMetric {
  type: string;
  memory: { workingSetSize: number };
}

export interface MainMemoryUsage {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

const MB = 1024 * 1024;

const toMb = (bytes: number): number => Math.round(bytes / MB);

export type MemoryLogCounters = Readonly<Record<string, number>>;

export function formatMemorySample(
  main: MainMemoryUsage,
  metrics: readonly MemoryLogMetric[] | undefined,
  counters: MemoryLogCounters = {},
): string {
  const byType = new Map<string, number[]>();
  let totalKb = 0;
  for (const m of metrics ?? []) {
    const kb = m.memory.workingSetSize;
    totalKb += kb;
    const list = byType.get(m.type) ?? [];
    list.push(Math.round(kb / 1024));
    byType.set(m.type, list);
  }
  const groups = [...byType]
    .map(([type, sizes]) => `${type}=${sizes.sort((a, b) => b - a).join(',')}`)
    .join(' ');
  return (
    `sample main{rss=${toMb(main.rss)} heapUsed=${toMb(main.heapUsed)} heapTotal=${toMb(main.heapTotal)} ` +
    `external=${toMb(main.external)} arrayBuffers=${toMb(main.arrayBuffers)}} ` +
    (metrics ? `processes=${metrics.length} total=${Math.round(totalKb / 1024)} ` : '') +
    Object.entries(counters).map(([key, value]) => `${key}=${Math.round(value)} `).join('') +
    `${groups} (MB)`
  );
}

export interface EventLoopDelayHistogram {
  percentile(percentile: number): number;
  readonly max: number;
  reset(): void;
  disable(): boolean;
}

const NS_PER_MS = 1_000_000;

export function createEventLoopDelayCounters(histogram: EventLoopDelayHistogram): {
  counters(): MemoryLogCounters;
  stop(): void;
} {
  return {
    counters() {
      const p99 = histogram.percentile(99) / NS_PER_MS;
      const max = histogram.max / NS_PER_MS;
      histogram.reset();
      return { eventLoopDelayP99Ms: Math.round(p99), eventLoopDelayMaxMs: Math.round(max) };
    },
    stop() {
      histogram.disable();
    },
  };
}

export interface MemoryLogDeps {
  getMetrics?(): readonly MemoryLogMetric[];
  getProcessMemoryInfo?(): Promise<{ private: number; shared: number }>;
  memoryUsage(): MainMemoryUsage;
  counters?(): MemoryLogCounters;
  log: { info(message: string): void; warn(message: string, meta?: Record<string, unknown>): void };
  intervalMs: number;
}

export function startMemoryLog(deps: MemoryLogDeps): () => void {
  let stopped = false;
  let busy = false;
  startV8RetainedHeapTracking();
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    markMainLoopOperation('timer:memory-log');
    busy = true;
    try {
      const main = deps.memoryUsage();
      const metrics = deps.getMetrics?.();
      const heap = getHeapStatistics();
      const counters = deps.counters?.();
      const codeSpace = readV8CodeSpace();
      const retainedHeapBytes = readV8RetainedHeapBytes();
      let codeStatistics: ReturnType<typeof readV8HeapCodeStatistics> = {};
      try {
        codeStatistics = readV8HeapCodeStatistics();
      } catch (err) {
        deps.log.warn('memory sample code statistics failed', { error: err instanceof Error ? err.message : String(err) });
      }
      const workers = await sampleWorkerMemory(deps.getProcessMemoryInfo);
      if (stopped) return;
      deps.log.info(formatMemorySample(main, metrics, {
        ...counters,
        mainHeapPhysicalBytes: heap.total_physical_size,
        ...(retainedHeapBytes !== undefined ? { mainHeapRetainedBytes: retainedHeapBytes } : {}),
        mainV8MallocBytes: heap.malloced_memory,
        mainCodeSpaceUsedBytes: codeSpace.usedBytes,
        mainCodeSpaceCommittedBytes: codeSpace.committedBytes,
        ...(codeStatistics.codeAndMetadataBytes !== undefined
          ? { mainV8CodeAndMetadataBytes: codeStatistics.codeAndMetadataBytes } : {}),
        ...(codeStatistics.bytecodeAndMetadataBytes !== undefined
          ? { mainV8BytecodeAndMetadataBytes: codeStatistics.bytecodeAndMetadataBytes } : {}),
        ...(codeStatistics.externalScriptSourceBytes !== undefined
          ? { mainV8ExternalScriptSourceBytes: codeStatistics.externalScriptSourceBytes } : {}),
        ...(codeStatistics.cpuProfilerMetadataBytes !== undefined
          ? { mainV8CpuProfilerMetadataBytes: codeStatistics.cpuProfilerMetadataBytes } : {}),
        ...workers,
      }));
    } catch (err) {
      if (!stopped) deps.log.warn('memory sample failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      busy = false;
    }
  }, deps.intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
