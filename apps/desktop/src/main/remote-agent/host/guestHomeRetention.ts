import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  effectiveGuestHomeRetentionDays,
  type RemoteAgentLimits,
} from '../../../shared/remoteAgentLimits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PRUNABLE_SUBDIRS = [
  ['codex', 'sessions'],
  ['pi-sessions'],
] as const;
const CODEX_LOG_DB_FILES = [
  'logs_2.sqlite',
  'logs_2.sqlite-wal',
  'logs_2.sqlite-shm',
] as const;

export interface GuestHomeRetentionLog {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ActiveGuestScopesSnapshot {
  guestDirs: ReadonlySet<string>;
  nativeIds: ReadonlySet<string>;
}

export type GuestHomeLockRunner = <T>(guestDirName: string, fn: () => Promise<T>) => Promise<T>;

export interface PruneExpiredGuestHomesInput {
  runsRoot: string;
  limits: Pick<RemoteAgentLimits, 'guestHomeRetentionEnabled' | 'guestHomeRetentionDays'> | null | undefined;
  activeGuestDirs?: ReadonlySet<string>;
  activeNativeIds?: ReadonlySet<string>;
  readActiveGuestScopes?: () => ActiveGuestScopesSnapshot;
  withGuestHomeLock?: GuestHomeLockRunner;
  canContinue?: () => boolean;
  now?: number;
  log?: GuestHomeRetentionLog;
}

export interface PruneExpiredGuestHomesResult {
  skipped: boolean;
  retentionDays: number | null;
  removedGuestDirs: number;
  removedFiles: number;
  removedBytes: number;
  errors: number;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSafeChildName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function normalizePathForMatch(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function matchesActiveNativeId(
  targetPath: string,
  fileName: string,
  activeNativeIds: ReadonlySet<string>,
): boolean {
  if (activeNativeIds.size === 0) return false;
  const normalizedTarget = normalizePathForMatch(targetPath);
  for (const id of activeNativeIds) {
    if (!id) continue;
    if (id.includes('/') || id.includes('\\')) {
      if (normalizePathForMatch(id) === normalizedTarget) return true;
      const base = path.posix.basename(id.replace(/\\/g, '/'));
      if (base.length >= 4 && (process.platform === 'win32' ? base.toLowerCase() === fileName.toLowerCase() : base === fileName)) {
        return true;
      }
      continue;
    }
    if (id.length >= 4 && fileName.includes(id)) return true;
  }
  return false;
}

async function resolveSafeSubdir(
  rootDir: string,
  segments: readonly string[],
): Promise<{ dir: string | null; hadError: boolean }> {
  let current = rootDir;
  for (const segment of segments) {
    if (!isSafeChildName(segment)) return { dir: null, hadError: false };
    const next = path.resolve(current, segment);
    if (!isInside(rootDir, next)) return { dir: null, hadError: false };
    let stat;
    try {
      stat = await fsp.lstat(next);
    } catch (error) {
      return { dir: null, hadError: !isTransientFsError(error) };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { dir: null, hadError: false };
    }
    current = next;
  }
  return { dir: current, hadError: false };
}

interface TreeActivity {
  latestMtimeMs: number | null;
  totalBytes: number;
  hasError: boolean;
}

async function inspectGuestTree(dir: string): Promise<TreeActivity> {
  let latestMtimeMs: number | null = null;
  let totalBytes = 0;
  let hasError = false;
  let ownMtimeMs: number | null = null;

  try {
    const rootStat = await fsp.lstat(dir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { latestMtimeMs: null, totalBytes: 0, hasError: true };
    }
    ownMtimeMs = rootStat.mtimeMs;
  } catch (error) {
    return { latestMtimeMs: null, totalBytes: 0, hasError: !isTransientFsError(error) };
  }

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (!isTransientFsError(error)) hasError = true;
      continue;
    }
    for (const entry of entries) {
      if (!isSafeChildName(entry.name)) {
        hasError = true;
        continue;
      }
      const target = path.join(current, entry.name);
      let stat;
      try {
        stat = await fsp.lstat(target);
      } catch (error) {
        if (!isTransientFsError(error)) hasError = true;
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (latestMtimeMs === null || stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
        continue;
      }
      if (stat.isDirectory()) {
        stack.push(target);
        continue;
      }
      if (stat.isFile()) {
        totalBytes += stat.size;
        if (latestMtimeMs === null || stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
      }
    }
  }

  return {
    latestMtimeMs: latestMtimeMs ?? ownMtimeMs,
    totalBytes,
    hasError,
  };
}

async function pruneSubtreeFiles(
  guestDir: string,
  segments: readonly string[],
  cutoffMs: number,
  readActiveNativeIds: () => ReadonlySet<string>,
  shouldContinue: () => boolean,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  if (!shouldContinue()) return;
  const resolved = await resolveSafeSubdir(guestDir, segments);
  if (resolved.hadError) {
    counters.errors += 1;
    return;
  }
  if (!resolved.dir) return;
  const subtreeRoot = resolved.dir;

  const visit = async (dir: string, isRoot: boolean): Promise<void> => {
    if (!shouldContinue()) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
      return;
    }

    for (const entry of entries) {
      if (!shouldContinue()) return;
      if (!isSafeChildName(entry.name)) continue;
      const target = path.resolve(dir, entry.name);
      if (!isInside(subtreeRoot, target)) continue;
      let stat;
      try {
        stat = await fsp.lstat(target);
      } catch (error) {
        if (!isTransientFsError(error)) counters.errors += 1;
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await visit(target, false);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.mtimeMs >= cutoffMs) continue;
      if (matchesActiveNativeId(target, entry.name, readActiveNativeIds())) continue;
      if (!shouldContinue()) return;
      try {
        await fsp.unlink(target);
        counters.removedFiles += 1;
        counters.removedBytes += stat.size;
      } catch (error) {
        if (!isTransientFsError(error)) counters.errors += 1;
      }
    }

    if (!isRoot && shouldContinue()) {
      try {
        const remaining = await fsp.readdir(dir);
        if (remaining.length === 0) await fsp.rmdir(dir);
      } catch {
      }
    }
  };

  await visit(subtreeRoot, true);
}

async function pruneExpiredCodexLogDb(
  guestDir: string,
  cutoffMs: number,
  shouldContinue: () => boolean,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  if (!shouldContinue()) return;
  const resolvedCodex = await resolveSafeSubdir(guestDir, ['codex']);
  if (resolvedCodex.hadError) {
    counters.errors += 1;
    return;
  }
  if (!resolvedCodex.dir) return;
  const codexDir = resolvedCodex.dir;
  const mainDbPath = path.join(codexDir, CODEX_LOG_DB_FILES[0]);
  let mainStat;
  try {
    mainStat = await fsp.lstat(mainDbPath);
  } catch (error) {
    if (!isTransientFsError(error)) counters.errors += 1;
    return;
  }
  if (!mainStat.isFile() || mainStat.isSymbolicLink()) return;

  let latestMtimeMs = mainStat.mtimeMs;
  const targets: Array<{ filePath: string; size: number }> = [{ filePath: mainDbPath, size: mainStat.size }];
  for (const companion of CODEX_LOG_DB_FILES.slice(1)) {
    const companionPath = path.join(codexDir, companion);
    try {
      const stat = await fsp.lstat(companionPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
      targets.push({ filePath: companionPath, size: stat.size });
    } catch (error) {
      if (!isTransientFsError(error)) {
        counters.errors += 1;
        return;
      }
    }
  }
  if (latestMtimeMs >= cutoffMs) return;

  for (const target of targets) {
    if (!shouldContinue()) return;
    try {
      await fsp.unlink(target.filePath);
      counters.removedFiles += 1;
      counters.removedBytes += target.size;
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
    }
  }
}

export async function pruneExpiredGuestHomes(
  input: PruneExpiredGuestHomesInput,
): Promise<PruneExpiredGuestHomesResult> {
  const retentionDays = effectiveGuestHomeRetentionDays(input.limits);
  if (retentionDays === null) {
    return {
      skipped: true,
      retentionDays: null,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    };
  }

  const now = input.now ?? Date.now();
  const cutoffMs = now - retentionDays * DAY_MS;
  const fallbackScopes: ActiveGuestScopesSnapshot = {
    guestDirs: input.activeGuestDirs ?? new Set<string>(),
    nativeIds: input.activeNativeIds ?? new Set<string>(),
  };
  const readScopes = input.readActiveGuestScopes ?? (() => fallbackScopes);
  const runWithLock: GuestHomeLockRunner = input.withGuestHomeLock ?? ((_name, fn) => fn());
  const shouldContinue = input.canContinue ?? (() => true);
  const guestHomesRoot = path.resolve(input.runsRoot, 'guest-homes');

  if (!shouldContinue()) {
    return {
      skipped: true,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    };
  }

  let entries;
  try {
    entries = await fsp.readdir(guestHomesRoot, { withFileTypes: true });
  } catch (error) {
    if (isTransientFsError(error)) {
      return {
        skipped: false,
        retentionDays,
        removedGuestDirs: 0,
        removedFiles: 0,
        removedBytes: 0,
        errors: 0,
      };
    }
    input.log?.warn('Guest-homes retention sweep could not read root directory', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      skipped: false,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 1,
    };
  }

  let removedGuestDirs = 0;
  const counters = { removedFiles: 0, removedBytes: 0, errors: 0 };

  for (const entry of entries) {
    if (!shouldContinue()) break;
    if (!isSafeChildName(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const guestDir = path.resolve(guestHomesRoot, entry.name);
    if (!isInside(guestHomesRoot, guestDir)) continue;

    await runWithLock(entry.name, async () => {
      if (!shouldContinue()) return;
      const liveScopes = readScopes();
      const isActive = liveScopes.guestDirs.has(entry.name);
      if (!isActive) {
        const activity = await inspectGuestTree(guestDir);
        if (shouldContinue() && !readScopes().guestDirs.has(entry.name) && !activity.hasError && activity.latestMtimeMs !== null && activity.latestMtimeMs < cutoffMs) {
          try {
            const dirStat = await fsp.lstat(guestDir);
            if (!dirStat.isSymbolicLink() && dirStat.isDirectory() && shouldContinue()) {
              await fsp.rm(guestDir, { recursive: true, force: true });
              removedGuestDirs += 1;
              counters.removedBytes += activity.totalBytes;
              return;
            }
          } catch (error) {
            if (!isTransientFsError(error)) counters.errors += 1;
          }
        }
      }

      for (const segments of PRUNABLE_SUBDIRS) {
        if (!shouldContinue()) return;
        await pruneSubtreeFiles(guestDir, segments, cutoffMs, () => readScopes().nativeIds, shouldContinue, counters);
      }

      if (shouldContinue() && !readScopes().guestDirs.has(entry.name)) {
        await pruneExpiredCodexLogDb(guestDir, cutoffMs, shouldContinue, counters);
      }
    });
  }

  const result: PruneExpiredGuestHomesResult = {
    skipped: false,
    retentionDays,
    removedGuestDirs,
    removedFiles: counters.removedFiles,
    removedBytes: counters.removedBytes,
    errors: counters.errors,
  };

  if (result.removedGuestDirs > 0 || result.removedFiles > 0 || result.errors > 0) {
    input.log?.info('Guest-homes retention sweep completed', {
      retentionDays,
      removedGuestDirs: result.removedGuestDirs,
      removedFiles: result.removedFiles,
      removedBytes: result.removedBytes,
      errors: result.errors,
    });
  }

  return result;
}

export interface GuestHomeRetentionSweeperDeps {
  runsRoot: string;
  readLimits(): RemoteAgentLimits;
  activeGuestScopes(): ActiveGuestScopesSnapshot;
  withGuestHomeLock?: GuestHomeLockRunner;
  canContinue?: () => boolean;
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  log?: GuestHomeRetentionLog;
}

export interface GuestHomeRetentionSweeper {
  trigger(): Promise<PruneExpiredGuestHomesResult | null>;
  dispose(): void;
  whenIdle(): Promise<void>;
}

export function createGuestHomeRetentionSweeper(
  deps: GuestHomeRetentionSweeperDeps,
): GuestHomeRetentionSweeper {
  const initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  let disposed = false;
  let inFlight: Promise<PruneExpiredGuestHomesResult | null> | null = null;
  let rerunRequested = false;

  const runOnce = async (): Promise<PruneExpiredGuestHomesResult | null> => {
    const shouldContinue = () => !disposed && (deps.canContinue?.() ?? true);
    if (!shouldContinue()) return null;
    let limits: RemoteAgentLimits;
    try {
      limits = deps.readLimits();
    } catch (error) {
      deps.log?.warn('Guest-homes retention sweep skipped because limits could not be read', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (effectiveGuestHomeRetentionDays(limits) === null) return null;

    try {
      return await pruneExpiredGuestHomes({
        runsRoot: deps.runsRoot,
        limits,
        readActiveGuestScopes: () => deps.activeGuestScopes(),
        withGuestHomeLock: deps.withGuestHomeLock,
        canContinue: shouldContinue,
        now: deps.now?.(),
        log: deps.log,
      });
    } catch (error) {
      deps.log?.warn('Guest-homes retention sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const trigger = (): Promise<PruneExpiredGuestHomesResult | null> => {
    if (disposed) return Promise.resolve(null);
    if (inFlight) {
      rerunRequested = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        let combined: PruneExpiredGuestHomesResult | null = null;
        do {
          rerunRequested = false;
          const next = await runOnce();
          if (next) {
            combined = combined
              ? {
                  skipped: combined.skipped && next.skipped,
                  retentionDays: next.retentionDays ?? combined.retentionDays,
                  removedGuestDirs: combined.removedGuestDirs + next.removedGuestDirs,
                  removedFiles: combined.removedFiles + next.removedFiles,
                  removedBytes: combined.removedBytes + next.removedBytes,
                  errors: combined.errors + next.errors,
                }
              : next;
          }
        } while (rerunRequested && !disposed);
        return combined;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const initialTimer = setTimeout(() => {
    void trigger();
  }, initialDelayMs);
  initialTimer.unref?.();

  const periodicTimer = setInterval(() => {
    void trigger();
  }, intervalMs);
  periodicTimer.unref?.();

  return {
    trigger,
    dispose() {
      disposed = true;
      rerunRequested = false;
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    },
    async whenIdle(): Promise<void> {
      while (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },
  };
}
