import type { Stats } from 'node:fs';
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

export type GuestHomeLockRunner = <T>(guestDirName: string, fn: () => Promise<T>) => Promise<T | undefined>;

export interface PruneExpiredGuestHomesInput {
  runsRoot: string;
  limits: Pick<RemoteAgentLimits, 'guestHomeRetentionEnabled' | 'guestHomeRetentionDays'> | null | undefined;
  activeGuestDirs?: ReadonlySet<string>;
  activeNativeIds?: ReadonlySet<string>;
  readActiveGuestScopes?: () => ActiveGuestScopesSnapshot | null;
  withGuestHomeLock?: GuestHomeLockRunner;
  canContinue?: () => boolean;
  inspectLstat?: (targetPath: string) => Promise<Stats>;
  removeFile?: (filePath: string) => Promise<void>;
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
  interrupted: boolean;
}

const INTERRUPTED_TREE_ACTIVITY: TreeActivity = {
  latestMtimeMs: null,
  totalBytes: 0,
  hasError: false,
  interrupted: true,
};

async function inspectGuestTree(
  dir: string,
  shouldContinue: () => boolean,
  inspectLstat: (targetPath: string) => Promise<Stats>,
): Promise<TreeActivity> {
  if (!shouldContinue()) return INTERRUPTED_TREE_ACTIVITY;
  let latestMtimeMs: number | null = null;
  let totalBytes = 0;
  let hasError = false;
  let ownMtimeMs: number | null = null;

  try {
    const rootStat = await inspectLstat(dir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { latestMtimeMs: null, totalBytes: 0, hasError: true, interrupted: false };
    }
    ownMtimeMs = rootStat.mtimeMs;
  } catch (error) {
    return { latestMtimeMs: null, totalBytes: 0, hasError: !isTransientFsError(error), interrupted: false };
  }

  const stack = [dir];
  while (stack.length > 0) {
    if (!shouldContinue()) return INTERRUPTED_TREE_ACTIVITY;
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (!isTransientFsError(error)) hasError = true;
      continue;
    }
    for (const entry of entries) {
      if (!shouldContinue()) return INTERRUPTED_TREE_ACTIVITY;
      if (!isSafeChildName(entry.name)) {
        hasError = true;
        continue;
      }
      const target = path.join(current, entry.name);
      let stat;
      try {
        stat = await inspectLstat(target);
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

  if (!shouldContinue()) return INTERRUPTED_TREE_ACTIVITY;
  return {
    latestMtimeMs: latestMtimeMs ?? ownMtimeMs,
    totalBytes,
    hasError,
    interrupted: false,
  };
}

async function removeEntryFile(
  target: string,
  isSymbolicLink: boolean,
  removeFile: (filePath: string) => Promise<void>,
): Promise<void> {
  try {
    await removeFile(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (process.platform === 'win32' && isSymbolicLink && (code === 'EPERM' || code === 'EISDIR')) {
      await fsp.rmdir(target);
      return;
    }
    throw error;
  }
}

async function removeGuestDirInterruptible(
  guestDir: string,
  guestDirName: string,
  readScopes: () => ActiveGuestScopesSnapshot | null,
  shouldContinue: () => boolean,
  removeFile: (filePath: string) => Promise<void>,
  counters: { removedBytes: number; errors: number },
): Promise<boolean> {
  const canDelete = (): boolean => {
    if (!shouldContinue()) return false;
    const liveScopes = readScopes();
    return liveScopes !== null && !liveScopes.guestDirs.has(guestDirName);
  };

  const removeDir = async (dir: string, isRoot: boolean): Promise<boolean> => {
    if (!canDelete()) return false;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isTransientFsError(error)) return true;
      counters.errors += 1;
      return false;
    }

    let completed = true;
    for (const entry of entries) {
      if (!canDelete()) return false;
      if (!isSafeChildName(entry.name)) {
        counters.errors += 1;
        completed = false;
        continue;
      }
      const target = path.resolve(dir, entry.name);
      if (!isInside(guestDir, target)) {
        counters.errors += 1;
        completed = false;
        continue;
      }
      let stat;
      try {
        stat = await fsp.lstat(target);
      } catch (error) {
        if (!isTransientFsError(error)) {
          counters.errors += 1;
          completed = false;
        }
        continue;
      }
      if (stat.isDirectory()) {
        const subCompleted = await removeDir(target, false);
        if (!subCompleted) {
          completed = false;
          if (!canDelete()) return false;
        }
        continue;
      }
      if (!canDelete()) return false;
      try {
        await removeEntryFile(target, stat.isSymbolicLink(), removeFile);
        if (stat.isFile()) counters.removedBytes += stat.size;
      } catch (error) {
        if (!isTransientFsError(error)) {
          counters.errors += 1;
          completed = false;
        }
      }
    }

    if (!completed || !canDelete()) return false;
    try {
      if (isRoot) {
        const dirStat = await fsp.lstat(dir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
      }
      await fsp.rmdir(dir);
      return true;
    } catch (error) {
      if (isTransientFsError(error)) return true;
      counters.errors += 1;
      return false;
    }
  };

  return removeDir(guestDir, true);
}

async function pruneSubtreeFiles(
  guestDir: string,
  segments: readonly string[],
  cutoffMs: number,
  readScopes: () => ActiveGuestScopesSnapshot | null,
  shouldContinue: () => boolean,
  removeFile: (filePath: string) => Promise<void>,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  if (!shouldContinue() || readScopes() === null) return;
  const resolved = await resolveSafeSubdir(guestDir, segments);
  if (resolved.hadError) {
    counters.errors += 1;
    return;
  }
  if (!resolved.dir) return;
  const subtreeRoot = resolved.dir;

  const visit = async (dir: string, isRoot: boolean, dirMtimeMs = Infinity): Promise<boolean> => {
    if (!shouldContinue() || readScopes() === null) return false;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
      return false;
    }

    let removedInside = false;
    for (const entry of entries) {
      if (!shouldContinue() || readScopes() === null) return removedInside;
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
        if (await visit(target, false, stat.mtimeMs)) removedInside = true;
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.mtimeMs >= cutoffMs) continue;
      const liveScopes = readScopes();
      if (!liveScopes || !shouldContinue()) return removedInside;
      if (matchesActiveNativeId(target, entry.name, liveScopes.nativeIds)) continue;
      try {
        await removeFile(target);
        counters.removedFiles += 1;
        counters.removedBytes += stat.size;
        removedInside = true;
      } catch (error) {
        if (!isTransientFsError(error)) counters.errors += 1;
      }
    }

    if (!isRoot && (removedInside || dirMtimeMs < cutoffMs) && shouldContinue() && readScopes() !== null) {
      try {
        const remaining = await fsp.readdir(dir);
        if (remaining.length === 0) {
          await fsp.rmdir(dir);
          return true;
        }
      } catch {
      }
    }
    return removedInside;
  };

  await visit(subtreeRoot, true);
}

async function pruneExpiredCodexLogDb(
  guestDir: string,
  guestDirName: string,
  cutoffMs: number,
  readScopes: () => ActiveGuestScopesSnapshot | null,
  shouldContinue: () => boolean,
  removeFile: (filePath: string) => Promise<void>,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  const canDelete = (): boolean => {
    if (!shouldContinue()) return false;
    const liveScopes = readScopes();
    return liveScopes !== null && !liveScopes.guestDirs.has(guestDirName);
  };
  if (!canDelete()) return;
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
    if (!canDelete()) return;
    try {
      await removeFile(target.filePath);
      counters.removedFiles += 1;
      counters.removedBytes += target.size;
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
    }
  }
}

type OwnedRootStatus = 'ok' | 'missing' | 'unsafe' | 'error';

async function verifyOwnedGuestHomesRoot(
  runsRoot: string,
  guestHomesRoot: string,
  log?: GuestHomeRetentionLog,
): Promise<OwnedRootStatus> {
  for (const [segment, target] of [
    ['remote-agent', runsRoot],
    ['remote-agent/guest-homes', guestHomesRoot],
  ] as const) {
    let stat;
    try {
      stat = await fsp.lstat(target);
    } catch (error) {
      if (isTransientFsError(error)) return 'missing';
      log?.warn('Guest-homes retention sweep could not inspect root directory', {
        segment,
        error: error instanceof Error ? error.message : String(error),
      });
      return 'error';
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      log?.warn('Guest-homes retention sweep skipped unsafe root directory', {
        segment,
      });
      return 'unsafe';
    }
  }
  return 'ok';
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
  const inspectLstat = input.inspectLstat ?? (targetPath => fsp.lstat(targetPath));
  const removeFile = input.removeFile ?? (filePath => fsp.unlink(filePath));
  const runsRoot = path.resolve(input.runsRoot);
  const guestHomesRoot = path.resolve(runsRoot, 'guest-homes');

  if (!shouldContinue() || readScopes() === null) {
    return {
      skipped: true,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    };
  }

  const initialRootStatus = await verifyOwnedGuestHomesRoot(runsRoot, guestHomesRoot, input.log);
  if (initialRootStatus === 'missing') {
    return {
      skipped: false,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    };
  }
  if (initialRootStatus === 'unsafe') {
    return {
      skipped: true,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    };
  }
  if (initialRootStatus === 'error') {
    return {
      skipped: false,
      retentionDays,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 1,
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
  let abortedByRootCheck = false;
  const counters = { removedFiles: 0, removedBytes: 0, errors: 0 };

  const ensureRootsSafe = async (): Promise<boolean> => {
    const status = await verifyOwnedGuestHomesRoot(runsRoot, guestHomesRoot, input.log);
    if (status === 'ok') return true;
    if (status === 'error') counters.errors += 1;
    abortedByRootCheck = true;
    return false;
  };

  for (const entry of entries) {
    if (abortedByRootCheck || !shouldContinue() || readScopes() === null) break;
    if (!isSafeChildName(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const guestDir = path.resolve(guestHomesRoot, entry.name);
    if (!isInside(guestHomesRoot, guestDir)) continue;

    await runWithLock(entry.name, async () => {
      if (abortedByRootCheck || !shouldContinue()) return;
      const liveScopes = readScopes();
      if (!liveScopes) return;
      if (!(await ensureRootsSafe())) return;
      const isActive = liveScopes.guestDirs.has(entry.name);
      if (!isActive) {
        const activity = await inspectGuestTree(
          guestDir,
          () => shouldContinue() && readScopes() !== null,
          inspectLstat,
        );
        if (activity.interrupted) return;
        const postInspectScopes = readScopes();
        if (
          shouldContinue()
          && postInspectScopes !== null
          && !postInspectScopes.guestDirs.has(entry.name)
          && !activity.hasError
          && activity.latestMtimeMs !== null
          && activity.latestMtimeMs < cutoffMs
        ) {
          if (!(await ensureRootsSafe())) return;
          try {
            const dirStat = await fsp.lstat(guestDir);
            if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
              const removed = await removeGuestDirInterruptible(
                guestDir,
                entry.name,
                readScopes,
                shouldContinue,
                removeFile,
                counters,
              );
              if (removed) removedGuestDirs += 1;
              return;
            }
          } catch (error) {
            if (!isTransientFsError(error)) counters.errors += 1;
          }
        }
      }

      for (const segments of PRUNABLE_SUBDIRS) {
        if (abortedByRootCheck || !shouldContinue() || readScopes() === null) return;
        if (!(await ensureRootsSafe())) return;
        await pruneSubtreeFiles(guestDir, segments, cutoffMs, readScopes, shouldContinue, removeFile, counters);
      }

      const logScopes = readScopes();
      if (!abortedByRootCheck && shouldContinue() && logScopes !== null && !logScopes.guestDirs.has(entry.name)) {
        if (!(await ensureRootsSafe())) return;
        await pruneExpiredCodexLogDb(guestDir, entry.name, cutoffMs, readScopes, shouldContinue, removeFile, counters);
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
  activeGuestScopes(): ActiveGuestScopesSnapshot | null;
  withGuestHomeLock?: GuestHomeLockRunner;
  canContinue?: () => boolean;
  inspectLstat?: (targetPath: string) => Promise<Stats>;
  removeFile?: (filePath: string) => Promise<void>;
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
        inspectLstat: deps.inspectLstat,
        removeFile: deps.removeFile,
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
