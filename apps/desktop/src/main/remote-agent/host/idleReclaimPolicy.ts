/**
 * 远程 Agent 宿主机的温和空闲驻留回收策略（LRU 驻留上限 + 低可用内存危险水位提前回收）。
 *
 * 与 Desktop Main 和 Node Host（apps/host）共用，不依赖 Electron。
 * 只提供策略常量、水位计算与跨平台可用内存采样；真正的忙闲判据与无感收回（idleReclaimed）
 * 留在 runHost.ts 中与主巡检保持同一套语义。
 */
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIB = 1024 * 1024 * 1024;
const SMALL_HOST_MEMORY_MAX_BYTES = 16 * GIB;

export type HostMemoryPressureLevel = 'normal' | 'warn' | 'critical';

export interface HostMemorySnapshot {
  totalBytes: number;
  availableBytes: number;
  /** 操作系统原生内存压力等级（如 macOS `kern.memorystatus_vm_pressure_level`）。 */
  pressureLevel?: HostMemoryPressureLevel;
  /** 操作系统压缩器占用的物理内存字节数（如 macOS `vm_stat` 的 `Pages occupied by compressor`）。 */
  compressedBytes?: number;
}

export type HostMemoryReader = () => HostMemorySnapshot | null | Promise<HostMemorySnapshot | null>;

/**
 * 温和空闲驻留回收参数。
 * - 只作用于真正空闲（!busyForReclaim）、可无感续接、且无未答异步提问卡的本机驻留进程（不含中转 run）。
 * - 固定 idleMinutes === 0 时整套自动回收停用（尊重用户「不自动收回」的显式设置）。
 */
export interface IdleResidentReclaimPolicy {
  /** 本机空闲驻留进程的宽松高水位（超出后按最久未活跃顺序温和回收）；0 表示不启用数量上限。 */
  maxIdleResident: number;
  /** LRU 触发后温和回落到的低水位（迟滞缓冲带，避免在上限附近反复回收与冷启）。 */
  targetIdleResident: number;
  /** LRU 提前回收的最小空闲门槛（毫秒），近期交互过的会话绝不被提前回收。 */
  lruMinIdleMs: number;
  /** 单次巡检经 LRU 最多回收的冷进程数，平滑释放避免瞬时批量杀进程抖动。 */
  lruMaxEvictPerSweep: number;
  /** 是否启用低可用内存危险水位的温和提前回收。 */
  memoryPressureEnabled: boolean;
  /** 进入内存危险水位的可用内存比例（与绝对上限取较小值，兼顾 8G–128G 宿主机）。 */
  memoryDangerEnterRatio: number;
  /** 进入内存危险水位的可用内存绝对上限（字节）。 */
  memoryDangerEnterMaxBytes: number;
  /** 退出内存危险水位的可用内存比例（迟滞恢复水位）。 */
  memoryDangerExitRatio: number;
  /** 退出内存危险水位的可用内存绝对上限（字节）。 */
  memoryDangerExitMaxBytes: number;
  /** 进入内存危险水位的压缩器物理占用比例（如 macOS 内存压缩抖动兜底）。 */
  memoryCompressedEnterRatio: number;
  /** 退出内存危险水位的压缩器物理占用比例（迟滞恢复水位）。 */
  memoryCompressedExitRatio: number;
  /** 内存危险水位提前回收的最小空闲门槛（毫秒）。 */
  memoryPressureMinIdleMs: number;
  /** 内存危险水位每轮最多温和回收的冷进程数。 */
  memoryPressureEvictBatch: number;
  /** 内存危险水位两轮回收之间的冷却时间（毫秒），给操作系统回收进程 RSS 留出生效窗口。 */
  memoryPressureCooldownMs: number;
  /** 异步内存采样（macOS vm_stat / Linux /proc/meminfo）的最小刷新间隔（毫秒）。 */
  memorySampleIntervalMs: number;
  /** 缓存内存快照的最大有效时长（毫秒），过期样本按不可用处理、绝不误回收。 */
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
  memoryPressureMinIdleMs: 5 * 60_000,
  memoryPressureEvictBatch: 2,
  memoryPressureCooldownMs: 15_000,
  memorySampleIntervalMs: 15_000,
  memorySampleMaxAgeMs: 60_000,
};

/** 16 GiB 及以下宿主机采用更温和的默认空闲驻留水位（12/8），避免大量空闲进程占满物理内存并触发压缩。 */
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

/**
 * 带迟滞的内存压力状态转移：
 * - 任一危险信号触发（低可用内存 / OS 原生压力 warn|critical / 压缩器占物理内存过高）即进入压力态；
 * - 仅当全部信号均恢复至安全退出水位后才退出压力态，防止临界抖动。
 */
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
  >,
): { active: boolean; enterBytes: number; exitBytes: number } {
  const { enterBytes, exitBytes } = memoryDangerThresholds(snapshot.totalBytes, policy);
  const compressedEnabled = policy.memoryCompressedEnterRatio > 0 && snapshot.compressedBytes !== undefined;
  const compressedEnterBytes = Math.round(snapshot.totalBytes * policy.memoryCompressedEnterRatio);
  const compressedExitBytes = Math.round(snapshot.totalBytes * policy.memoryCompressedExitRatio);
  const entering = snapshot.availableBytes < enterBytes
    || snapshot.pressureLevel === 'warn'
    || snapshot.pressureLevel === 'critical'
    || (compressedEnabled && snapshot.compressedBytes! >= compressedEnterBytes);
  if (entering) return { active: true, enterBytes, exitBytes };
  const recovered = snapshot.availableBytes >= exitBytes
    && (snapshot.pressureLevel === undefined || snapshot.pressureLevel === 'normal')
    && (!compressedEnabled || snapshot.compressedBytes! <= compressedExitBytes);
  return { active: recovered ? false : currentlyActive, enterBytes, exitBytes };
}

export function normalizeMemorySnapshot(sample: HostMemorySnapshot | null | undefined): HostMemorySnapshot | null {
  if (!sample) return null;
  const { totalBytes, availableBytes, pressureLevel, compressedBytes } = sample;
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
  return {
    totalBytes,
    availableBytes,
    ...(validPressure !== undefined ? { pressureLevel: validPressure } : {}),
    ...(validCompressed !== undefined ? { compressedBytes: validCompressed } : {}),
  };
}

/** 解析 macOS `sysctl -n kern.memorystatus_vm_pressure_level`（1=normal, 2=warn, 4=critical）。 */
export function parseDarwinMemoryPressureLevel(output: string): HostMemoryPressureLevel | undefined {
  const parsed = Number(output.trim());
  if (!Number.isInteger(parsed)) return undefined;
  if (parsed === 1) return 'normal';
  if (parsed === 2) return 'warn';
  if (parsed >= 4) return 'critical';
  return undefined;
}

/**
 * 解析 macOS `vm_stat` 输出，解决仅用 `free + inactive + speculative` 在内存压缩场景下失真的问题：
 * - `Pages inactive` 同时包含文件缓存页和脏匿名页；当 `File-backed pages` 存在时，将可立即回收的
 *   inactive 页限制在 `min(inactive, fileBacked)`，避免把待压缩/换出的匿名页误算为可用内存；
 * - 同步提取 `Pages occupied by compressor` 作为 `compressedBytes`，兜底重度内存压缩场景。
 */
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

/** Linux 的 os.freemem() 只看 MemFree，忽略可回收页缓存；优先读 /proc/meminfo 的 MemAvailable。 */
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

/**
 * 跨平台读取本机可用物理内存与压力状态：
 * - Windows：os.freemem() 底层即 GlobalMemoryStatusEx().ullAvailPhys，同步无开销；
 * - macOS：异步读取 /usr/bin/vm_stat（按 File-backed 修正 inactive 并读取压缩器占用）叠加
 *   /usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level，兼顾内存压缩与原生内核压力；
 * - Linux：优先异步读 /proc/meminfo 的 MemAvailable，读不到再回退 os.freemem()。
 */
export function readDefaultHostMemory(): HostMemorySnapshot | null | Promise<HostMemorySnapshot | null> {
  const totalBytes = os.totalmem();
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (process.platform === 'win32') {
    return normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() });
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
      return parseDarwinVmStatSnapshot(vmStatResult.value.stdout, totalBytes, pressureLevel);
    });
  }
  if (process.platform === 'linux') {
    return fsp.readFile('/proc/meminfo', 'utf8')
      .then((content) => {
        const availableBytes = parseLinuxMemInfoAvailableBytes(content) ?? os.freemem();
        return normalizeMemorySnapshot({ totalBytes, availableBytes });
      })
      .catch(() => normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() }));
  }
  return normalizeMemorySnapshot({ totalBytes, availableBytes: os.freemem() });
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * 宿主机可用内存采样器：
 * - 同步读取器（Windows 默认实现或单测桩）按需即时读取，不引入人为滞后；
 * - 异步读取器（macOS vm_stat / Linux /proc/meminfo）按 sampleIntervalMs 节流且单飞，
 *   结果缓存并在超过 maxAgeMs 后失效，避免陈旧样本误触发回收。
 */
export function createHostMemorySampler(
  reader: HostMemoryReader = readDefaultHostMemory,
  options: { now: () => number; sampleIntervalMs: number; maxAgeMs: number },
) {
  let disposed = false;
  let asyncMode = false;
  let inFlight = false;
  let generation = 0;
  let lastAttemptAt = -Infinity;
  let cached: { sample: HostMemorySnapshot; at: number } | null = null;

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
    inFlight = true;
    lastAttemptAt = at;
    void pending
      .then((raw) => {
        if (disposed || sampleGeneration !== generation) return;
        const normalized = normalizeMemorySnapshot(raw);
        if (normalized) cached = { sample: normalized, at: options.now() };
      })
      .catch(() => undefined)
      .finally(() => {
        if (sampleGeneration === generation) inFlight = false;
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
            inFlight = false;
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
    /** 回收批次完成后作废旧缓存与在途旧采样，确保下一批在冷却后依据回收后的新鲜内存重估。 */
    invalidate(): void {
      generation += 1;
      inFlight = false;
      cached = null;
      lastAttemptAt = -Infinity;
    },
    dispose(): void {
      disposed = true;
      generation += 1;
      inFlight = false;
      cached = null;
    },
  };
}
