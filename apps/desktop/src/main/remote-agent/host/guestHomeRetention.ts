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

export interface PruneExpiredGuestHomesInput {
  runsRoot: string;
  limits: Pick<RemoteAgentLimits, 'guestHomeRetentionEnabled' | 'guestHomeRetentionDays'> | null | undefined;
  activeGuestDirs?: ReadonlySet<string>;
  activeNativeIds?: ReadonlySet<string>;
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

function matchesActiveNativeId(name: string, activeNativeIds: ReadonlySet<string>): boolean {
  if (activeNativeIds.size === 0) return false;
  for (const id of activeNativeIds) {
    if (id.length >= 4 && name.includes(id)) return true;
  }
  return false;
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
        // Never follow symlinks; treat symlink mtime conservatively.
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
  subtreeRoot: string,
  cutoffMs: number,
  activeNativeIds: ReadonlySet<string>,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  let rootStat;
  try {
    rootStat = await fsp.lstat(subtreeRoot);
  } catch (error) {
    if (!isTransientFsError(error)) counters.errors += 1;
    return;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;

  const visit = async (dir: string, isRoot: boolean): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
      return;
    }

    for (const entry of entries) {
      if (!isSafeChildName(entry.name)) continue;
      const target = path.join(dir, entry.name);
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
      if (matchesActiveNativeId(entry.name, activeNativeIds)) continue;
      try {
        await fsp.unlink(target);
        counters.removedFiles += 1;
        counters.removedBytes += stat.size;
      } catch (error) {
        if (!isTransientFsError(error)) counters.errors += 1;
      }
    }

    if (!isRoot) {
      try {
        const remaining = await fsp.readdir(dir);
        if (remaining.length === 0) await fsp.rmdir(dir);
      } catch {
        // Ignore ENOTEMPTY / EBUSY / ENOENT during best-effort empty directory cleanup.
      }
    }
  };

  await visit(subtreeRoot, true);
}

async function pruneExpiredCodexLogDb(
  guestDir: string,
  cutoffMs: number,
  counters: { removedFiles: number; removedBytes: number; errors: number },
): Promise<void> {
  const codexDir = path.join(guestDir, 'codex');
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
    try {
      await fsp.unlink(target.filePath);
      counters.removedFiles += 1;
      counters.removedBytes += target.size;
    } catch (error) {
      if (!isTransientFsError(error)) counters.errors += 1;
    }
  }
}

/**
 * 按本机保留天数淘汰 `remote-agent/guest-homes` 下过期数据。
 *
 * 双重保护：仅当 `guestHomeRetentionEnabled === true` 且 `guestHomeRetentionDays` 为有效正整数时才执行，
 * 否则直接返回空操作，绝不访问或删除任何文件。
 *
 * 清理策略：
 * 1. 整个受邀者目录无进行中任务，且目录内最新文件修改时间早于截止时间 → 删除整个受邀者目录；
 * 2. 活跃或近期活动过的受邀者目录 → 仅清理 `codex/sessions/` 与 `pi-sessions/` 下早于截止时间且不属于
 *    当前运行中任务的单条历史文件（并清理空日期目录）；无活跃任务时同时清理过期的 `codex/logs_2.sqlite`。
 */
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
  const activeGuestDirs = input.activeGuestDirs ?? new Set<string>();
  const activeNativeIds = input.activeNativeIds ?? new Set<string>();
  const guestHomesRoot = path.resolve(input.runsRoot, 'guest-homes');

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
    if (!isSafeChildName(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const guestDir = path.resolve(guestHomesRoot, entry.name);
    if (!isInside(guestHomesRoot, guestDir)) continue;

    const isActive = activeGuestDirs.has(entry.name);
    if (!isActive) {
      const activity = await inspectGuestTree(guestDir);
      if (!activity.hasError && activity.latestMtimeMs !== null && activity.latestMtimeMs < cutoffMs) {
        try {
          await fsp.rm(guestDir, { recursive: true, force: true });
          removedGuestDirs += 1;
          counters.removedBytes += activity.totalBytes;
          continue;
        } catch (error) {
          if (!isTransientFsError(error)) counters.errors += 1;
        }
      }
    }

    for (const segments of PRUNABLE_SUBDIRS) {
      await pruneSubtreeFiles(path.join(guestDir, ...segments), cutoffMs, activeNativeIds, counters);
    }

    if (!isActive) {
      await pruneExpiredCodexLogDb(guestDir, cutoffMs, counters);
    }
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
  activeGuestScopes(): { guestDirs: ReadonlySet<string>; nativeIds: ReadonlySet<string> };
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  log?: GuestHomeRetentionLog;
}

export interface GuestHomeRetentionSweeper {
  trigger(): Promise<PruneExpiredGuestHomesResult | null>;
  dispose(): void;
}

/**
 * 本机 guest-homes 定期淘汰调度器：
 * - 单飞互斥，避免并发扫描同一目录；
 * - 启动延迟 60 秒后首次检查，之后每 6 小时执行一次；
 * - 设置保存启用时可通过 `trigger()` 立即触发一次检查。
 */
export function createGuestHomeRetentionSweeper(
  deps: GuestHomeRetentionSweeperDeps,
): GuestHomeRetentionSweeper {
  const initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  let disposed = false;
  let inFlight: Promise<PruneExpiredGuestHomesResult | null> | null = null;
  let rerunRequested = false;

  const runOnce = async (): Promise<PruneExpiredGuestHomesResult | null> => {
    if (disposed) return null;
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

    const scopes = deps.activeGuestScopes();
    try {
      return await pruneExpiredGuestHomes({
        runsRoot: deps.runsRoot,
        limits,
        activeGuestDirs: scopes.guestDirs,
        activeNativeIds: scopes.nativeIds,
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
  };
}
