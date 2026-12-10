import { promises as fsp } from 'node:fs';

import {
  isCodexDatedChatDir,
  MAX_GIT_WORKTREE_WALK_DEPTH,
  parentDirectoryForGitSearch,
  parseGitWorktreeRoot,
  parseWindowsUncPath,
  platformPath,
  probePathKey,
  type ClassifyEnv,
} from './classify.js';
import type { ImportSourceId, SourceSession } from './types.js';

export type PathStatOutcome = 'directory' | 'file' | 'missing' | 'unreachable';

export interface SessionPathProbeIo {
  statKind: (p: string) => Promise<PathStatOutcome>;
  readFile: (p: string) => Promise<string | null>;
}

export interface SessionPathProbeStats {
  probed: number;
  timedOut: number;
  unreachable: number;
  skipped: number;
}

export interface SessionPathProberOptions {
  io?: SessionPathProbeIo;
  uncTimeoutMs?: number;
  localTimeoutMs?: number;
  bucketCooldownMs?: number;
  maxConcurrentLocal?: number;
  maxStuckUncKernelProbes?: number;
  maxStuckTotalKernelProbes?: number;
  driveTimeoutTripThreshold?: number;
}

export interface SessionPathProbeResult {
  existsByKey: Map<string, boolean>;
  worktreeByKey: Map<string, string | null>;
  stats: SessionPathProbeStats;
}

export interface SessionPathProber {
  probeCwds: (
    cwds: readonly string[],
    env: Pick<ClassifyEnv, 'platform' | 'homeDir'>,
  ) => Promise<SessionPathProbeResult>;
  getStuckKernelProbeCounts: () => { unc: number; total: number };
  getActiveKernelProbeCounts: () => { unc: number; total: number };
  reset: () => void;
}

type ProbeBucketKind = 'unc' | 'drive' | 'mount' | 'local';

interface ProbeBucket {
  kind: ProbeBucketKind;
  key: string;
  tripThreshold: number;
}

type BoundedProbeOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'timeout' | 'tripped' | 'saturated' };

type GitMarkerResolution =
  | { kind: 'worktree'; root: string | null }
  | { kind: 'repo' }
  | { kind: 'missing' }
  | { kind: 'abort' };

const DEFAULT_UNC_TIMEOUT_MS = 1_500;
const DEFAULT_LOCAL_TIMEOUT_MS = 2_000;
const DEFAULT_BUCKET_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_LOCAL = 8;
const DEFAULT_MAX_STUCK_UNC_KERNEL_PROBES = 1;
const DEFAULT_MAX_STUCK_TOTAL_KERNEL_PROBES = 2;
const DEFAULT_DRIVE_TIMEOUT_TRIP_THRESHOLD = 2;
const MAX_TRIPPED_BUCKETS = 128;
const MAX_GIT_FILE_BYTES = 64 * 1024;

const WINDOWS_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)?([A-Za-z]):[\\/]/;
const DARWIN_VOLUME_RE = /^\/Volumes\/([^/]+)(?:\/|$)/;
const LINUX_MNT_RE = /^\/mnt\/([^/]+)(?:\/|$)/;
const LINUX_MEDIA_RE = /^\/(?:run\/)?media\/([^/]+)\/([^/]+)(?:\/|$)/;

const UNREACHABLE_FS_CODES = new Set([
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETRESET',
  'ENETDOWN',
  'EPIPE',
  'EIO',
]);

function classifyStatError(error: unknown): PathStatOutcome {
  if (!error || typeof error !== 'object') return 'missing';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && UNREACHABLE_FS_CODES.has(code)) return 'unreachable';
  return 'missing';
}

async function defaultStatKind(p: string): Promise<PathStatOutcome> {
  try {
    const stat = await fsp.stat(p);
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    return 'missing';
  } catch (error) {
    return classifyStatError(error);
  }
}

async function defaultReadFile(p: string): Promise<string | null> {
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(p, 'r');
    const buffer = Buffer.allocUnsafe(MAX_GIT_FILE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_GIT_FILE_BYTES, 0);
    return buffer.toString('utf-8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const DEFAULT_IO: SessionPathProbeIo = {
  statKind: defaultStatKind,
  readFile: defaultReadFile,
};

function extractWindowsDrive(p: string): string | null {
  const match = WINDOWS_DRIVE_RE.exec(p);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function isRiskyBucket(bucket: ProbeBucket): boolean {
  return bucket.kind !== 'local';
}

function probeBucketFor(
  p: string,
  platform: NodeJS.Platform,
  homeDrive: string | null,
  driveTripThreshold: number,
): ProbeBucket {
  if (platform === 'win32') {
    const unc = parseWindowsUncPath(p);
    if (unc) {
      return { kind: 'unc', key: `unc:${unc.host.toLowerCase()}`, tripThreshold: 1 };
    }
    const drive = extractWindowsDrive(p);
    if (drive) {
      if (homeDrive && drive === homeDrive) {
        return { kind: 'local', key: `home-drive:${drive}:`, tripThreshold: Number.POSITIVE_INFINITY };
      }
      return { kind: 'drive', key: `drive:${drive}:`, tripThreshold: driveTripThreshold };
    }
    return { kind: 'local', key: 'local', tripThreshold: Number.POSITIVE_INFINITY };
  }
  if (platform === 'darwin') {
    const match = DARWIN_VOLUME_RE.exec(p);
    if (match?.[1]) {
      return { kind: 'mount', key: `mount:/Volumes/${match[1]}`, tripThreshold: 1 };
    }
    return { kind: 'local', key: 'local', tripThreshold: Number.POSITIVE_INFINITY };
  }
  const mediaMatch = LINUX_MEDIA_RE.exec(p);
  if (mediaMatch?.[1] && mediaMatch?.[2]) {
    return { kind: 'mount', key: `mount:/media/${mediaMatch[1]}/${mediaMatch[2]}`, tripThreshold: 1 };
  }
  const mntMatch = LINUX_MNT_RE.exec(p);
  if (mntMatch?.[1]) {
    return { kind: 'mount', key: `mount:/mnt/${mntMatch[1]}`, tripThreshold: 1 };
  }
  return { kind: 'local', key: 'local', tripThreshold: Number.POSITIVE_INFINITY };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await worker(items[index]!);
      }
    }),
  );
}

export function createSessionPathProber(options: SessionPathProberOptions = {}): SessionPathProber {
  const io = options.io ?? DEFAULT_IO;
  const uncTimeoutMs = options.uncTimeoutMs ?? DEFAULT_UNC_TIMEOUT_MS;
  const localTimeoutMs = options.localTimeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS;
  const bucketCooldownMs = options.bucketCooldownMs ?? DEFAULT_BUCKET_COOLDOWN_MS;
  const maxConcurrentLocal = Math.max(1, options.maxConcurrentLocal ?? DEFAULT_MAX_CONCURRENT_LOCAL);
  const maxActiveUncKernelProbes = Math.max(1, options.maxStuckUncKernelProbes ?? DEFAULT_MAX_STUCK_UNC_KERNEL_PROBES);
  const maxActiveTotalKernelProbes = Math.max(
    maxActiveUncKernelProbes,
    options.maxStuckTotalKernelProbes ?? DEFAULT_MAX_STUCK_TOTAL_KERNEL_PROBES,
  );
  const driveTimeoutTripThreshold = Math.max(
    1,
    options.driveTimeoutTripThreshold ?? DEFAULT_DRIVE_TIMEOUT_TRIP_THRESHOLD,
  );

  const trippedBuckets = new Map<string, number>();
  const consecutiveTimeouts = new Map<string, number>();
  const activeBucketTurns = new Set<string>();
  const slotWaiters: Array<() => void> = [];
  let inFlightUncKernelProbes = 0;
  let inFlightTotalKernelProbes = 0;
  let stuckUncKernelProbes = 0;
  let stuckTotalKernelProbes = 0;

  const wakeSlotWaiters = () => {
    const waiters = slotWaiters.splice(0, slotWaiters.length);
    for (const wake of waiters) wake();
  };

  const pruneExpiredBuckets = (now: number) => {
    for (const [bucketKey, expiresAt] of trippedBuckets) {
      if (expiresAt <= now) trippedBuckets.delete(bucketKey);
    }
  };

  const isBucketTripped = (bucket: ProbeBucket, now: number): boolean => {
    const expiresAt = trippedBuckets.get(bucket.key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      trippedBuckets.delete(bucket.key);
      return false;
    }
    return true;
  };

  const tripBucket = (bucket: ProbeBucket, now: number) => {
    if (!Number.isFinite(bucket.tripThreshold)) return;
    pruneExpiredBuckets(now);
    trippedBuckets.delete(bucket.key);
    while (trippedBuckets.size >= MAX_TRIPPED_BUCKETS) {
      const oldestKey = trippedBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      trippedBuckets.delete(oldestKey);
    }
    trippedBuckets.set(bucket.key, now + bucketCooldownMs);
    consecutiveTimeouts.delete(bucket.key);
    wakeSlotWaiters();
  };

  const recordBucketTimeout = (bucket: ProbeBucket, now: number) => {
    if (!Number.isFinite(bucket.tripThreshold)) return;
    const count = (consecutiveTimeouts.get(bucket.key) ?? 0) + 1;
    if (count >= bucket.tripThreshold) {
      tripBucket(bucket, now);
    } else {
      consecutiveTimeouts.set(bucket.key, count);
    }
  };

  const acquireKernelSlot = async (bucket: ProbeBucket): Promise<'acquired' | 'tripped' | 'saturated'> => {
    const risky = isRiskyBucket(bucket);
    while (true) {
      if (isBucketTripped(bucket, Date.now())) return 'tripped';
      if (bucket.kind === 'unc' && stuckUncKernelProbes >= maxActiveUncKernelProbes) return 'saturated';
      if (stuckTotalKernelProbes >= maxActiveTotalKernelProbes) return 'saturated';

      const bucketFree = !risky || !activeBucketTurns.has(bucket.key);
      const globalFree = inFlightTotalKernelProbes < maxActiveTotalKernelProbes;
      const uncFree = bucket.kind !== 'unc' || inFlightUncKernelProbes < maxActiveUncKernelProbes;

      if (bucketFree && globalFree && uncFree) {
        if (risky) activeBucketTurns.add(bucket.key);
        inFlightTotalKernelProbes += 1;
        if (bucket.kind === 'unc') inFlightUncKernelProbes += 1;
        return 'acquired';
      }

      await new Promise<void>((resolve) => {
        slotWaiters.push(resolve);
      });
    }
  };

  const runBoundedProbe = async <T>(
    bucket: ProbeBucket,
    operation: () => Promise<T>,
  ): Promise<BoundedProbeOutcome<T>> => {
    const risky = isRiskyBucket(bucket);
    const reservation = await acquireKernelSlot(bucket);
    if (reservation !== 'acquired') {
      return { ok: false, reason: reservation };
    }

    const timeoutMs = bucket.kind === 'unc' ? uncTimeoutMs : localTimeoutMs;
    let settled = false;
    let timedOut = false;

    const releaseBucketTurn = () => {
      if (!risky) return;
      activeBucketTurns.delete(bucket.key);
    };

    const releaseKernelReservation = () => {
      inFlightTotalKernelProbes = Math.max(0, inFlightTotalKernelProbes - 1);
      if (bucket.kind === 'unc') {
        inFlightUncKernelProbes = Math.max(0, inFlightUncKernelProbes - 1);
      }
    };

    const rawPromise = Promise.resolve().then(operation);

    return new Promise<BoundedProbeOutcome<T>>((resolve) => {
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOut = true;
        stuckTotalKernelProbes += 1;
        if (bucket.kind === 'unc') stuckUncKernelProbes += 1;
        releaseBucketTurn();
        recordBucketTimeout(bucket, Date.now());
        wakeSlotWaiters();
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      timer.unref?.();

      rawPromise.then(
        (value) => {
          clearTimeout(timer);
          releaseKernelReservation();
          if (timedOut) {
            stuckTotalKernelProbes = Math.max(0, stuckTotalKernelProbes - 1);
            if (bucket.kind === 'unc') stuckUncKernelProbes = Math.max(0, stuckUncKernelProbes - 1);
            wakeSlotWaiters();
            return;
          }
          if (settled) return;
          settled = true;
          releaseBucketTurn();
          consecutiveTimeouts.delete(bucket.key);
          wakeSlotWaiters();
          resolve({ ok: true, value });
        },
        () => {
          clearTimeout(timer);
          releaseKernelReservation();
          if (timedOut) {
            stuckTotalKernelProbes = Math.max(0, stuckTotalKernelProbes - 1);
            if (bucket.kind === 'unc') stuckUncKernelProbes = Math.max(0, stuckUncKernelProbes - 1);
            wakeSlotWaiters();
            return;
          }
          if (settled) return;
          settled = true;
          releaseBucketTurn();
          wakeSlotWaiters();
          resolve({ ok: true, value: undefined as T });
        },
      );
    });
  };

  const probeCwds: SessionPathProber['probeCwds'] = async (cwds, env) => {
    const existsByKey = new Map<string, boolean>();
    const worktreeByKey = new Map<string, string | null>();
    const stats: SessionPathProbeStats = { probed: 0, timedOut: 0, unreachable: 0, skipped: 0 };

    const homeDrive = env.platform === 'win32' ? extractWindowsDrive(env.homeDir) : null;
    const pathApi = platformPath(env.platform);

    const uniqueEntries = new Map<string, { cwd: string; bucket: ProbeBucket }>();
    for (const cwd of cwds) {
      if (!cwd) continue;
      const normalizedKey = probePathKey(cwd, env.platform);
      if (uniqueEntries.has(normalizedKey)) continue;
      if (env.platform === 'win32') {
        const unc = parseWindowsUncPath(cwd);
        if (unc && !unc.share) {
          existsByKey.set(normalizedKey, false);
          worktreeByKey.set(normalizedKey, null);
          stats.skipped += 1;
          continue;
        }
      }
      const bucket = probeBucketFor(cwd, env.platform, homeDrive, driveTimeoutTripThreshold);
      uniqueEntries.set(normalizedKey, { cwd, bucket });
    }

    const gitMarkerCache = new Map<string, Promise<GitMarkerResolution>>();

    const probeGitMarkerAt = (dir: string, bucket: ProbeBucket): Promise<GitMarkerResolution> => {
      const dirKey = probePathKey(dir, env.platform);
      const cached = gitMarkerCache.get(dirKey);
      if (cached) return cached;
      const promise = (async (): Promise<GitMarkerResolution> => {
        const gitPath = pathApi.join(dir, '.git');
        const statResult = await runBoundedProbe(bucket, () => io.statKind(gitPath));
        if (!statResult.ok) {
          if (statResult.reason === 'timeout') stats.timedOut += 1;
          else stats.skipped += 1;
          return { kind: 'abort' };
        }
        const kind = statResult.value ?? 'missing';
        if (kind === 'unreachable') {
          stats.unreachable += 1;
          tripBucket(bucket, Date.now());
          return { kind: 'abort' };
        }
        if (kind === 'directory') return { kind: 'repo' };
        if (kind === 'file') {
          const fileResult = await runBoundedProbe(bucket, () => io.readFile(gitPath));
          if (!fileResult.ok) {
            if (fileResult.reason === 'timeout') stats.timedOut += 1;
            else stats.skipped += 1;
            return { kind: 'abort' };
          }
          const content = fileResult.value ?? null;
          return {
            kind: 'worktree',
            root: content !== null ? parseGitWorktreeRoot(content, dir, env.platform) : null,
          };
        }
        return { kind: 'missing' };
      })();
      gitMarkerCache.set(dirKey, promise);
      return promise;
    };

    const probeSingleEntry = async (normalizedKey: string, entry: { cwd: string; bucket: ProbeBucket }) => {
      const { cwd, bucket } = entry;
      const dirResult = await runBoundedProbe(bucket, () => io.statKind(cwd));
      if (!dirResult.ok) {
        if (dirResult.reason === 'timeout') {
          stats.probed += 1;
          stats.timedOut += 1;
        } else {
          stats.skipped += 1;
        }
        existsByKey.set(normalizedKey, false);
        worktreeByKey.set(normalizedKey, null);
        return;
      }
      stats.probed += 1;
      const dirKind = dirResult.value ?? 'missing';
      if (dirKind === 'unreachable') {
        stats.unreachable += 1;
        tripBucket(bucket, Date.now());
        existsByKey.set(normalizedKey, false);
        worktreeByKey.set(normalizedKey, null);
        return;
      }
      existsByKey.set(normalizedKey, dirKind === 'directory');

      let found: string | null = null;
      let dir = cwd;
      for (let i = 0; i < MAX_GIT_WORKTREE_WALK_DEPTH; i += 1) {
        const marker = await probeGitMarkerAt(dir, bucket);
        if (marker.kind === 'worktree') {
          found = marker.root;
          break;
        }
        if (marker.kind === 'repo' || marker.kind === 'abort') {
          break;
        }
        const parent = parentDirectoryForGitSearch(dir, env.platform);
        if (!parent) break;
        dir = parent;
      }
      worktreeByKey.set(normalizedKey, found);
    };

    const localEntries: Array<[string, { cwd: string; bucket: ProbeBucket }]> = [];
    const riskyByBucket = new Map<string, Array<[string, { cwd: string; bucket: ProbeBucket }]>>();
    for (const pair of uniqueEntries) {
      if (isRiskyBucket(pair[1].bucket)) {
        const bucketKey = pair[1].bucket.key;
        const list = riskyByBucket.get(bucketKey);
        if (list) list.push(pair);
        else riskyByBucket.set(bucketKey, [pair]);
      } else {
        localEntries.push(pair);
      }
    }

    await Promise.all([
      runWithConcurrency(localEntries, maxConcurrentLocal, async ([normalizedKey, entry]) => {
        await probeSingleEntry(normalizedKey, entry);
      }),
      runWithConcurrency([...riskyByBucket.values()], maxConcurrentLocal, async (bucketEntries) => {
        for (const [normalizedKey, entry] of bucketEntries) {
          await probeSingleEntry(normalizedKey, entry);
        }
      }),
    ]);

    return { existsByKey, worktreeByKey, stats };
  };

  return {
    probeCwds,
    getStuckKernelProbeCounts: () => ({ unc: stuckUncKernelProbes, total: stuckTotalKernelProbes }),
    getActiveKernelProbeCounts: () => ({ unc: inFlightUncKernelProbes, total: inFlightTotalKernelProbes }),
    reset: () => {
      trippedBuckets.clear();
      consecutiveTimeouts.clear();
      activeBucketTurns.clear();
      inFlightUncKernelProbes = 0;
      inFlightTotalKernelProbes = 0;
      stuckUncKernelProbes = 0;
      stuckTotalKernelProbes = 0;
      wakeSlotWaiters();
    },
  };
}

export async function resolveScannedSessionPaths(params: {
  settled: ReadonlyArray<{
    adapter: { id: ImportSourceId; label: string };
    result: { sessions: SourceSession[]; internalCount: number } | null;
    error: string | null;
  }>;
  existing: { imported: ReadonlySet<string> };
  env: ClassifyEnv;
  prober: SessionPathProber;
}): Promise<{
  env: ClassifyEnv;
  resolveWorktree: (cwd: string) => string | null;
  stats: SessionPathProbeStats;
}> {
  const { settled, existing, env, prober } = params;
  const importedKeys = new Set(existing.imported);
  const nativeKeys = new Set<string>();
  const wrappers: SourceSession[] = [];
  for (const { result, error } of settled) {
    if (error || !result) continue;
    for (const s of result.sessions) {
      const key = `${s.source}:${s.sourceSessionId}`;
      if (!s.underlyingNativeKey) {
        nativeKeys.add(key);
        continue;
      }
      wrappers.push(s);
      if (existing.imported.has(key)) {
        importedKeys.add(s.underlyingNativeKey);
      }
    }
  }

  const candidateCwds: string[] = [];
  for (const { result, error } of settled) {
    if (error || !result) continue;
    for (const s of result.sessions) {
      if (s.underlyingNativeKey) continue;
      if (!s.cwd || s.dialogue === true) continue;
      const key = `${s.source}:${s.sourceSessionId}`;
      if (importedKeys.has(key)) continue;
      if (isCodexDatedChatDir(s.cwd, env)) continue;
      candidateCwds.push(s.cwd);
    }
  }

  const fallbackWrappers = new Map<string, SourceSession>();
  for (const s of wrappers) {
    const key = `${s.source}:${s.sourceSessionId}`;
    const nativeKey = s.underlyingNativeKey!;
    if (importedKeys.has(key) || importedKeys.has(nativeKey)) continue;
    if (nativeKeys.has(nativeKey)) continue;
    if (s.unsupportedVersion === 'metadata-only') continue;
    const previous = fallbackWrappers.get(nativeKey);
    if (!previous || (previous.unsupportedVersion && !s.unsupportedVersion)) {
      fallbackWrappers.set(nativeKey, s);
    }
  }
  for (const s of fallbackWrappers.values()) {
    if (!s.cwd || s.dialogue === true) continue;
    if (isCodexDatedChatDir(s.cwd, env)) continue;
    candidateCwds.push(s.cwd);
  }

  const { existsByKey, worktreeByKey, stats } = await prober.probeCwds(candidateCwds, env);

  const resolvedEnv: ClassifyEnv = {
    ...env,
    exists: (p) => existsByKey.get(probePathKey(p, env.platform)) ?? false,
    readFile: () => null,
  };
  const resolveWorktree = (cwd: string): string | null =>
    worktreeByKey.get(probePathKey(cwd, env.platform)) ?? null;

  return { env: resolvedEnv, resolveWorktree, stats };
}
