import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import v8 from 'node:v8';
import { readV8CodeSpace, V8_CODE_RANGE_LIMIT_BYTES } from '../../process-monitor/v8-code-space.js';
import { readV8RetainedHeapBytes } from '../../process-monitor/v8-retained-heap.js';

const execFileAsync = promisify(execFile);
const GIB = 1024 * 1024 * 1024;
const SMALL_HOST_MEMORY_MAX_BYTES = 16 * GIB;

export type HostMemoryPressureLevel = 'normal' | 'warn' | 'critical';

export interface HostMemorySnapshot {
  totalBytes: number;
  availableBytes: number;
  pressureLevel?: HostMemoryPressureLevel;
  compressedBytes?: number;
  v8HeapUsedBytes?: number;
  v8HeapRetainedBytes?: number;
  v8HeapLimitBytes?: number;
  v8CodeCommittedBytes?: number;
  v8CodeLimitBytes?: number;
}

export type HostMemoryReader = () => HostMemorySnapshot | null | Promise<HostMemorySnapshot | null>;

export interface IdleResidentReclaimPolicy {
  maxIdleResident: number;
  targetIdleResident: number;
  lruMinIdleMs: number;
  lruMaxEvictPerSweep: number;
  memoryPressureEnabled: boolean;
  memoryDangerEnterRatio: number;
  memoryDangerEnterMaxBytes: number;
  memoryDangerExitRatio: number;
  memoryDangerExitMaxBytes: number;
  memoryCompressedEnterRatio: number;
  memoryCompressedExitRatio: number;
  v8HeapDangerEnterRatio: number;
  v8HeapDangerExitRatio: number;
  memoryPressureMinIdleMs: number;
  memoryPressureEvictBatch: number;
  memoryPressureCooldownMs: number;
  memorySampleIntervalMs: number;
  memorySampleMaxAgeMs: number;
}

export const DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY: Readonly<IdleResidentReclaimPolicy> = {
  maxIdleResident: 16,
  targetIdleResident: 12,
  lruMinIdleMs: 10 * 60_000,
  lruMaxEvictPerSweep: 4,
  memoryPressureEnabled: true,
  memoryDangerEnterRatio: 0.10,
  memoryDangerEnterMaxBytes: 4 * GIB,
  memoryDangerExitRatio: 0.16,
  memoryDangerExitMaxBytes: 6 * GIB,
  memoryCompressedEnterRatio: 0.25,
  memoryCompressedExitRatio: 0.15,
  v8HeapDangerEnterRatio: 0.55,
  v8HeapDangerExitRatio: 0.40,
  memoryPressureMinIdleMs: 5 * 60_000,
  memoryPressureEvictBatch: 2,
  memoryPressureCooldownMs: 15_000,
  memorySampleIntervalMs: 15_000,
  memorySampleMaxAgeMs: 60_000,
};

export function defaultIdleResidentWatermarks(
  totalBytes: number = os.totalmem(),
): { maxIdleResident: number; targetIdleResident: number } {
  if (Number.isFinite(totalBytes) && totalBytes > 0 && totalBytes <= SMALL_HOST_MEMORY_MAX_BYTES) {
    return { maxIdleResident: 12, targetIdleResident: 8 };
  }
  return {
    maxIdleResident: DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.maxIdleResident,
    targetIdleResident: DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.targetIdleResident,
  };
}

function clampFinite(value: number, fallback: number, min: number, max = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function resolveIdleResidentReclaimPolicy(
  override?: Partial<IdleResidentReclaimPolicy> | false,
  totalBytes: number = os.totalmem(),
): IdleResidentReclaimPolicy {
  if (override === false) {
    return {
      ...DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
      maxIdleResident: 0,
      targetIdleResident: 0,
      memoryPressureEnabled: false,
    };
  }
  const watermarks = defaultIdleResidentWatermarks(totalBytes);
  const merged = {
    ...DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
    ...watermarks,
    ...override,
  };
  const maxIdleResident = Math.floor(clampFinite(merged.maxIdleResident, watermarks.maxIdleResident, 0));
  const defaultTarget = override?.maxIdleResident !== undefined && override.targetIdleResident === undefined
    ? Math.floor(maxIdleResident * 0.75)
    : merged.targetIdleResident;
  const targetIdleResident = maxIdleResident === 0
    ? 0
    : Math.floor(clampFinite(defaultTarget, Math.floor(maxIdleResident * 0.75), 0, maxIdleResident - 1));
  const memoryDangerEnterRatio = clampFinite(merged.memoryDangerEnterRatio, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryDangerEnterRatio, 0, 1);
  const memoryDangerExitRatio = clampFinite(
    merged.memoryDangerExitRatio,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryDangerExitRatio,
    memoryDangerEnterRatio,
    1,
  );
  const memoryDangerEnterMaxBytes = clampFinite(merged.memoryDangerEnterMaxBytes, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryDangerEnterMaxBytes, 0);
  const memoryDangerExitMaxBytes = clampFinite(
    merged.memoryDangerExitMaxBytes,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryDangerExitMaxBytes,
    memoryDangerEnterMaxBytes,
  );
  const memoryCompressedEnterRatio = clampFinite(
    merged.memoryCompressedEnterRatio,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryCompressedEnterRatio,
    0,
    1,
  );
  const memoryCompressedExitRatio = clampFinite(
    merged.memoryCompressedExitRatio,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryCompressedExitRatio,
    0,
    memoryCompressedEnterRatio,
  );
  const v8HeapDangerEnterRatio = clampFinite(
    merged.v8HeapDangerEnterRatio,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerEnterRatio,
    0,
    1,
  );
  const v8HeapDangerExitRatio = clampFinite(
    merged.v8HeapDangerExitRatio,
    DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerExitRatio,
    0,
    v8HeapDangerEnterRatio,
  );
  return {
    maxIdleResident,
    targetIdleResident,
    lruMinIdleMs: clampFinite(merged.lruMinIdleMs, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.lruMinIdleMs, 0),
    lruMaxEvictPerSweep: Math.floor(clampFinite(merged.lruMaxEvictPerSweep, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.lruMaxEvictPerSweep, 1)),
    memoryPressureEnabled: merged.memoryPressureEnabled !== false,
    memoryDangerEnterRatio,
    memoryDangerEnterMaxBytes,
    memoryDangerExitRatio,
    memoryDangerExitMaxBytes,
    memoryCompressedEnterRatio,
    memoryCompressedExitRatio,
    v8HeapDangerEnterRatio,
    v8HeapDangerExitRatio,
    memoryPressureMinIdleMs: clampFinite(merged.memoryPressureMinIdleMs, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryPressureMinIdleMs, 0),
    memoryPressureEvictBatch: Math.floor(clampFinite(merged.memoryPressureEvictBatch, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryPressureEvictBatch, 1)),
    memoryPressureCooldownMs: clampFinite(merged.memoryPressureCooldownMs, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memoryPressureCooldownMs, 0),
    memorySampleIntervalMs: clampFinite(merged.memorySampleIntervalMs, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memorySampleIntervalMs, 0),
    memorySampleMaxAgeMs: clampFinite(merged.memorySampleMaxAgeMs, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.memorySampleMaxAgeMs, 1_000),
  };
}

export function memoryDangerThresholds(
  totalBytes: number,
  policy: Pick<
    IdleResidentReclaimPolicy,
    'memoryDangerEnterRatio' | 'memoryDangerEnterMaxBytes' | 'memoryDangerExitRatio' | 'memoryDangerExitMaxBytes'
  >,
): { enterBytes: number; exitBytes: number } {
  const enterBytes = Math.min(
    totalBytes,
    Math.max(0, Math.min(Math.round(totalBytes * policy.memoryDangerEnterRatio), policy.memoryDangerEnterMaxBytes)),
  );
  const exitBytes = Math.min(
    totalBytes,
    Math.max(enterBytes, Math.min(Math.round(totalBytes * policy.memoryDangerExitRatio), policy.memoryDangerExitMaxBytes)),
  );
  return { enterBytes, exitBytes };
}

export type V8PressureSnapshot = Pick<
  HostMemorySnapshot,
  'v8HeapUsedBytes' | 'v8HeapRetainedBytes' | 'v8HeapLimitBytes' | 'v8CodeCommittedBytes' | 'v8CodeLimitBytes'
>;

function v8HeapRatio(snapshot: V8PressureSnapshot, enterRatio: number): number | undefined {
  const { v8HeapUsedBytes, v8HeapRetainedBytes, v8HeapLimitBytes } = snapshot;
  if (v8HeapUsedBytes === undefined || v8HeapLimitBytes === undefined || v8HeapLimitBytes <= 0) return undefined;
  const usedRatio = v8HeapUsedBytes / v8HeapLimitBytes;
  const usedRatioTooHighToTrustRetained = (1 + enterRatio) / 2;
  if (v8HeapRetainedBytes === undefined || usedRatio >= usedRatioTooHighToTrustRetained) return usedRatio;
  return Math.min(usedRatio, v8HeapRetainedBytes / v8HeapLimitBytes);
}

function v8PressureRatios(snapshot: V8PressureSnapshot, enterRatio: number) {
  const heapRatio = v8HeapRatio(snapshot, enterRatio);
  const codeRatio = snapshot.v8CodeCommittedBytes !== undefined
    && snapshot.v8CodeLimitBytes !== undefined
    && snapshot.v8CodeLimitBytes > 0
    ? snapshot.v8CodeCommittedBytes / snapshot.v8CodeLimitBytes
    : undefined;
  return { heapRatio, codeRatio };
}

function v8PressureRatio(snapshot: V8PressureSnapshot, enterRatio: number): number | undefined {
  const { heapRatio, codeRatio } = v8PressureRatios(snapshot, enterRatio);
  if (heapRatio === undefined) return codeRatio;
  if (codeRatio === undefined) return heapRatio;
  return Math.max(heapRatio, codeRatio);
}

export function pressureLogFields(
  snapshot: V8PressureSnapshot,
  policy: Pick<IdleResidentReclaimPolicy, 'v8HeapDangerEnterRatio'>,
  systemSources: readonly string[] = [],
) {
  const enter = policy.v8HeapDangerEnterRatio;
  const { heapRatio, codeRatio } = v8PressureRatios(snapshot, enter);
  const pressureSources = [...systemSources];
  if (enter > 0 && heapRatio !== undefined && heapRatio >= enter) pressureSources.push('v8-heap');
  if (enter > 0 && codeRatio !== undefined && codeRatio >= enter) pressureSources.push('v8-code');
  if (!pressureSources.length) pressureSources.push('hysteresis');
  const { v8HeapUsedBytes, v8HeapRetainedBytes, v8HeapLimitBytes, v8CodeCommittedBytes, v8CodeLimitBytes } = snapshot;
  return {
    pressureSources,
    ...(heapRatio !== undefined ? { v8HeapUsedBytes, v8HeapLimitBytes } : {}),
    ...(heapRatio !== undefined && v8HeapRetainedBytes !== undefined ? { v8HeapRetainedBytes } : {}),
    ...(codeRatio !== undefined ? { v8CodeCommittedBytes, v8CodeLimitBytes } : {}),
  };
}

export function evaluateV8HeapPressure(
  snapshot: V8PressureSnapshot,
  currentlyActive: boolean,
  policy: Partial<Pick<IdleResidentReclaimPolicy, 'v8HeapDangerEnterRatio' | 'v8HeapDangerExitRatio'>> = DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
): boolean {
  const enterRatio = policy.v8HeapDangerEnterRatio ?? DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerEnterRatio;
  const exitRatio = policy.v8HeapDangerExitRatio ?? DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerExitRatio;
  const ratio = v8PressureRatio(snapshot, enterRatio);
  if (enterRatio <= 0 || ratio === undefined) return false;
  if (ratio >= enterRatio) return true;
  if (ratio <= exitRatio) return false;
  return currentlyActive;
}

export const V8_HEAP_PRESSURE_RECHECK_MS = 10_000;

export function isV8HeapPressureUnconfirmed(
  snapshot: V8PressureSnapshot,
  policy: Pick<IdleResidentReclaimPolicy, 'v8HeapDangerEnterRatio'> = DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
): boolean {
  const enter = policy.v8HeapDangerEnterRatio;
  const heapRatio = v8HeapRatio(snapshot, enter);
  const usedRatio = v8HeapRatio({ ...snapshot, v8HeapRetainedBytes: undefined }, enter);
  return enter > 0 && heapRatio !== undefined && usedRatio !== undefined && usedRatio >= enter && heapRatio < enter;
}

export function createV8HeapPressureRecheck(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    update(needed: boolean): void {
      if (!needed) return cancel();
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, V8_HEAP_PRESSURE_RECHECK_MS);
      timer.unref?.();
    },
    cancel,
  };
}

export function readProcessV8HeapSnapshot(): V8PressureSnapshot | null {
  const stats = v8.getHeapStatistics();
  if (!Number.isFinite(stats.used_heap_size) || !Number.isFinite(stats.heap_size_limit) || stats.heap_size_limit <= 0) {
    return null;
  }
  const retainedBytes = readV8RetainedHeapBytes();
  return {
    v8HeapUsedBytes: stats.used_heap_size,
    ...(retainedBytes !== undefined ? { v8HeapRetainedBytes: retainedBytes } : {}),
    v8HeapLimitBytes: stats.heap_size_limit,
    ...(V8_CODE_RANGE_LIMIT_BYTES !== undefined
      ? { v8CodeCommittedBytes: readV8CodeSpace().committedBytes, v8CodeLimitBytes: V8_CODE_RANGE_LIMIT_BYTES }
      : {}),
  };
}

export function readValidProcessV8Pressure(): V8PressureSnapshot | null {
  try {
    const sample = readProcessV8HeapSnapshot();
    return sample && Object.values(sample).every(value => Number.isFinite(value) && value >= 0) ? sample : null;
  } catch {
    return null;
  }
}

export function evaluateMemoryPressure(
  snapshot: HostMemorySnapshot,
  currentlyActive: boolean,
  policy: Pick<
    IdleResidentReclaimPolicy,
    | 'memoryDangerEnterRatio'
    | 'memoryDangerEnterMaxBytes'
    | 'memoryDangerExitRatio'
    | 'memoryDangerExitMaxBytes'
    | 'memoryCompressedEnterRatio'
    | 'memoryCompressedExitRatio'
  > & Partial<Pick<IdleResidentReclaimPolicy, 'v8HeapDangerEnterRatio' | 'v8HeapDangerExitRatio'>>,
): { active: boolean; enterBytes: number; exitBytes: number; systemSources: string[] } {
  const { enterBytes, exitBytes } = memoryDangerThresholds(snapshot.totalBytes, policy);
  const compressedEnabled = policy.memoryCompressedEnterRatio > 0 && snapshot.compressedBytes !== undefined;
  const compressedEnterBytes = Math.round(snapshot.totalBytes * policy.memoryCompressedEnterRatio);
  const compressedExitBytes = Math.round(snapshot.totalBytes * policy.memoryCompressedExitRatio);
  const v8HeapActive = evaluateV8HeapPressure(snapshot, currentlyActive, policy);
  const v8EnterRatio = policy.v8HeapDangerEnterRatio ?? DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerEnterRatio;
  const v8ExitRatio = policy.v8HeapDangerExitRatio ?? DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY.v8HeapDangerExitRatio;
  const v8Ratio = v8PressureRatio(snapshot, v8EnterRatio);
  const v8HeapEnabled = v8EnterRatio > 0 && v8Ratio !== undefined;
  const v8HeapRatio = v8Ratio ?? 0;
  const systemSources: string[] = [];
  if (snapshot.availableBytes < enterBytes) systemSources.push('available');
  if (snapshot.pressureLevel === 'warn' || snapshot.pressureLevel === 'critical') systemSources.push('system');
  if (compressedEnabled && snapshot.compressedBytes! >= compressedEnterBytes) systemSources.push('compressed');
  if (systemSources.length || (v8HeapEnabled && v8HeapRatio >= v8EnterRatio)) {
    return { active: true, enterBytes, exitBytes, systemSources };
  }
  const recovered = snapshot.availableBytes >= exitBytes
    && (snapshot.pressureLevel === undefined || snapshot.pressureLevel === 'normal')
    && (!compressedEnabled || snapshot.compressedBytes! <= compressedExitBytes)
    && (!v8HeapEnabled || v8HeapRatio <= v8ExitRatio);
  return { active: recovered ? false : (currentlyActive || v8HeapActive), enterBytes, exitBytes, systemSources };
}

export function normalizeMemorySnapshot(sample: HostMemorySnapshot | null | undefined): HostMemorySnapshot | null {
  if (!sample) return null;
  const { totalBytes, availableBytes, pressureLevel, compressedBytes, v8HeapUsedBytes, v8HeapRetainedBytes, v8HeapLimitBytes, v8CodeCommittedBytes, v8CodeLimitBytes } = sample;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (!Number.isFinite(availableBytes) || availableBytes < 0 || availableBytes > totalBytes) return null;
  const validPressure = pressureLevel === 'normal' || pressureLevel === 'warn' || pressureLevel === 'critical'
    ? pressureLevel
    : undefined;
  const validCompressed = compressedBytes !== undefined
    && Number.isFinite(compressedBytes)
    && compressedBytes >= 0
    && compressedBytes <= totalBytes
    ? compressedBytes
    : undefined;
  const validV8Heap = v8HeapUsedBytes !== undefined
    && v8HeapLimitBytes !== undefined
    && Number.isFinite(v8HeapUsedBytes)
    && Number.isFinite(v8HeapLimitBytes)
    && v8HeapUsedBytes >= 0
    && v8HeapLimitBytes > 0
    ? {
        v8HeapUsedBytes,
        v8HeapLimitBytes,
        ...(v8HeapRetainedBytes !== undefined && Number.isFinite(v8HeapRetainedBytes) && v8HeapRetainedBytes >= 0
          ? { v8HeapRetainedBytes }
          : {}),
      }
    : undefined;
  const validV8Code = v8CodeCommittedBytes !== undefined
    && v8CodeLimitBytes !== undefined
    && Number.isFinite(v8CodeCommittedBytes)
    && Number.isFinite(v8CodeLimitBytes)
    && v8CodeCommittedBytes >= 0
    && v8CodeLimitBytes > 0
    ? { v8CodeCommittedBytes, v8CodeLimitBytes }
    : undefined;
  return {
    totalBytes,
    availableBytes,
    ...(validPressure !== undefined ? { pressureLevel: validPressure } : {}),
    ...(validCompressed !== undefined ? { compressedBytes: validCompressed } : {}),
    ...(validV8Heap ?? {}),
    ...(validV8Code ?? {}),
  };
}

export function parseDarwinMemoryPressureLevel(output: string): HostMemoryPressureLevel | undefined {
  const parsed = Number(output.trim());
  if (!Number.isInteger(parsed)) return undefined;
  if (parsed === 1) return 'normal';
  if (parsed === 2) return 'warn';
  if (parsed >= 4) return 'critical';
  return undefined;
}

export function parseDarwinVmStatSnapshot(
  output: string,
  totalBytes: number,
  pressureLevel?: HostMemoryPressureLevel,
): HostMemorySnapshot | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readMetric = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, 'm').exec(output);
    return match ? Number(match[1]) : null;
  };
  const free = readMetric('Pages free');
  const inactive = readMetric('Pages inactive');
  if (free === null || inactive === null) return null;
  const speculative = readMetric('Pages speculative') ?? 0;
  const purgeable = readMetric('Pages purgeable') ?? 0;
  const fileBacked = readMetric('File-backed pages');
  const compressorOccupied = readMetric('Pages occupied by compressor');
  const reclaimableInactive = fileBacked !== null ? Math.min(inactive, fileBacked) : inactive;
  const availableBytes = Math.min(totalBytes, (free + speculative + purgeable + reclaimableInactive) * pageSize);
  const compressedBytes = compressorOccupied !== null
    ? Math.min(totalBytes, compressorOccupied * pageSize)
    : undefined;
  return normalizeMemorySnapshot({
    totalBytes,
    availableBytes,
    ...(pressureLevel !== undefined ? { pressureLevel } : {}),
    ...(compressedBytes !== undefined ? { compressedBytes } : {}),
  });
}

export function parseLinuxMemInfoAvailableBytes(content: string): number | null {
  const readKb = (field: string): number | null => {
    const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, 'm').exec(content);
    return match ? Number(match[1]) * 1024 : null;
  };
  const direct = readKb('MemAvailable');
  if (direct !== null && Number.isFinite(direct)) return direct;
  const free = readKb('MemFree');
  const buffers = readKb('Buffers');
  const cached = readKb('Cached');
  if (free === null || buffers === null || cached === null) return null;
  const sum = free + buffers + cached;
  return Number.isFinite(sum) ? sum : null;
}

function withProcessV8Heap(snapshot: HostMemorySnapshot | null): HostMemorySnapshot | null {
  if (!snapshot) return null;
  const v8Heap = readProcessV8HeapSnapshot();
  return v8Heap ? normalizeMemorySnapshot({ ...snapshot, ...v8Heap }) : snapshot;
}

export function readDefaultHostMemory(): HostMemorySnapshot | null | Promise<HostMemorySnapshot | null> {
  const totalBytes = os.totalmem();
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (process.platform === 'win32') {
    return withProcessV8Heap(normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() }));
  }
  if (process.platform === 'darwin') {
    return Promise.allSettled([
      execFileAsync('/usr/bin/vm_stat', { timeout: 2_000 }),
      execFileAsync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2_000 }),
    ]).then(([vmStatResult, pressureResult]) => {
      if (vmStatResult.status !== 'fulfilled') return null;
      const pressureLevel = pressureResult.status === 'fulfilled'
        ? parseDarwinMemoryPressureLevel(pressureResult.value.stdout)
        : undefined;
      return withProcessV8Heap(parseDarwinVmStatSnapshot(vmStatResult.value.stdout, totalBytes, pressureLevel));
    });
  }
  if (process.platform === 'linux') {
    return fsp.readFile('/proc/meminfo', 'utf8')
      .then((content) => {
        const availableBytes = parseLinuxMemInfoAvailableBytes(content) ?? os.freemem();
        return withProcessV8Heap(normalizeMemorySnapshot({ totalBytes, availableBytes }));
      })
      .catch(() => withProcessV8Heap(normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() })));
  }
  return withProcessV8Heap(normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() }));
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

export function createHostMemorySampler(
  reader: HostMemoryReader = readDefaultHostMemory,
  options: { now: () => number; sampleIntervalMs: number; maxAgeMs: number },
) {
  let disposed = false;
  let asyncMode = false;
  let inFlight: Promise<void> | null = null;
  let generation = 0;
  let lastAttemptAt = -Infinity;
  let cached: { sample: HostMemorySnapshot; at: number; startedAt: number } | null = null;

  const readCached = (at: number): HostMemorySnapshot | null => {
    if (!cached) return null;
    if (at - cached.at > options.maxAgeMs) {
      cached = null;
      return null;
    }
    return cached.sample;
  };

  const trackAsync = (pending: Promise<HostMemorySnapshot | null>, at: number): void => {
    const sampleGeneration = generation;
    lastAttemptAt = at;
    inFlight = pending
      .then((raw) => {
        if (disposed || sampleGeneration !== generation) return;
        const normalized = normalizeMemorySnapshot(raw);
        if (normalized) cached = { sample: normalized, at: options.now(), startedAt: at };
      })
      .catch(() => undefined)
      .finally(() => {
        if (sampleGeneration === generation) inFlight = null;
      });
  };

  return {
    sample(at: number): HostMemorySnapshot | null {
      if (disposed) return null;
      if (asyncMode) {
        if (!inFlight && at - lastAttemptAt >= options.sampleIntervalMs) {
          try {
            trackAsync(Promise.resolve(reader()), at);
          } catch {
            lastAttemptAt = at;
          }
        }
        return readCached(at);
      }
      let result: HostMemorySnapshot | null | Promise<HostMemorySnapshot | null>;
      try {
        result = reader();
      } catch {
        return null;
      }
      if (isPromiseLike(result)) {
        asyncMode = true;
        trackAsync(result, at);
        return readCached(at);
      }
      return normalizeMemorySnapshot(result);
    },
    async sampleFresh(at: number, timeoutMs: number): Promise<HostMemorySnapshot | null> {
      const sample = this.sample(at);
      if (!asyncMode) return sample;
      const sampleGeneration = generation;
      const startedAt = lastAttemptAt;
      if (inFlight) {
        const remaining = timeoutMs - (at - startedAt);
        if (remaining <= 0) return null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([inFlight, new Promise<void>(resolve => {
            timer = setTimeout(resolve, remaining);
            timer.unref?.();
          })]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (sampleGeneration !== generation || inFlight || !cached || cached.startedAt !== startedAt
        || cached.at < startedAt || cached.at - startedAt > timeoutMs) return null;
      return readCached(options.now());
    },
    isCurrent(sample: HostMemorySnapshot, at: number): boolean {
      if (disposed || inFlight) return false;
      return !asyncMode || (cached?.startedAt === lastAttemptAt && readCached(at) === sample);
    },
    invalidate(): void {
      generation += 1;
      inFlight = null;
      cached = null;
      lastAttemptAt = -Infinity;
    },
    dispose(): void {
      disposed = true;
      generation += 1;
      inFlight = null;
      cached = null;
    },
  };
}
