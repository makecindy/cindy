/**
 * Direct safe batch cleanup, disk size estimation, and optional auto-cleanup policy
 * for idle Cindy-managed worktrees.
 *
 * Security & data-safety invariants (fail-closed):
 *   1. Never trust renderer-supplied paths or classifications: re-discover linked worktrees
 *      via `git worktree list --porcelain -z` and verify the physical path lives directly
 *      under `<physicalBaseRepo>/.cindy-worktrees/` or `.xdt-worktrees/` (non-symlink).
 *   2. Re-check active/unarchived DB session references, `.worktree-keep` sentinel,
 *      working-tree cleanliness, and unpushed commits inside `withWorktreeResourceLock`.
 *   3. Never directly delete dirty worktrees or non-managed external worktrees.
 *   4. Unpushed managed worktrees are only removed when explicitly opted-in (`allowUnpushed`),
 *      after capturing a durable Git recovery snapshot ref.
 *   5. Auto-cleanup is opt-in (default OFF) and strictly limited to `category === 'safe'`
 *      managed worktrees whose newest activity exceeds the configured `idleDays`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import originalFs from 'original-fs';
import path from 'node:path';
import Store from 'electron-store';

import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';
import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
  type WorktreeAutoCleanupPolicyPatch,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupCandidatesResponse,
  type WorktreeDirectCleanupItemResult,
  type WorktreeDirectCleanupRequest,
  type WorktreeDirectCleanupResult,
  type WorktreeRepoStorageOverview,
  type WorktreeStorageOverviewResponse,
} from '../../shared/worktreeWorkspaceClutter';
import { getDbClient } from '../localDb/client/current';
import { createLogger } from '../logger';
import { readOriginDefaultBranch } from './branchSync';
import { hasActiveGitOperation } from './conflictSnapshot';
import { captureWorktreeContent } from './contentSnapshot';
import { gitExec } from './gitExec';
import { runWithLowPriorityGit } from './gitPriority';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import {
  hasLiveSessionReference,
  loadLiveSessionPathKeys,
  type LiveSessionPathKeys,
} from './liveSessionRefs';
import { buildMultiboxRemoveArgs, shouldUseMultibox } from './multibox';
import { listRecycleRecords } from './recycleJournal';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { hasKeepSentinel } from './safety';
import * as store from './worktreeStore';

const fs = originalFs.promises;
const log = createLogger('idleWorktreeCleanup');

const CINDY_BRANCH_PATTERN = /^(?:cindy|xdt)\//;
const DISK_CACHE_TTL_MS = 60_000;
const DU_TIMEOUT_MS = 2_000;
const WALK_TIME_BUDGET_MS = 1_500;
const WALK_MAX_ENTRIES = 40_000;
const PROBE_CONCURRENCY = 4;
const OVERVIEW_REPO_CONCURRENCY = 3;
const MAX_OVERVIEW_REPOS = 24;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GIT_READ_OPTS = { timeoutMs: 5_000, extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' } };

interface CachedSizeEntry {
  bytes: number;
  approximate: boolean;
  expiresAt: number;
}

const sizeCache = new Map<string, CachedSizeEntry>();

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function safeRealpath(
  target: string,
  realpathFn: (p: string) => Promise<string>,
): Promise<string> {
  try {
    return await realpathFn(target);
  } catch {
    return path.resolve(target);
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface ParsedPorcelainWorktree {
  path: string;
  branch?: string;
  locked?: boolean;
  prunable?: boolean;
}

/** Parse `git worktree list --porcelain -z` (or newline-delimited porcelain) excluding repo root. */
export function parsePorcelainWorktrees(
  porcelain: string,
  repoRootKey: string,
): ParsedPorcelainWorktree[] {
  const isNul = porcelain.includes('\0');
  const blocks = isNul ? porcelain.split('\0\0') : porcelain.split(/\r?\n\r?\n/);
  const out: ParsedPorcelainWorktree[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block.trim()) continue;
    const lines = isNul ? block.split('\0') : block.split(/\r?\n/);
    let wtPath = '';
    let branch: string | undefined;
    let locked = false;
    let prunable = false;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch refs/heads/')) {
        branch = line.slice('branch refs/heads/'.length).trim();
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }
    if (!wtPath) continue;
    // Git always lists the primary checkout as the first block, and we also match by repoRootKey.
    if (i === 0 || normalizePathKey(wtPath) === repoRootKey) continue;
    out.push({
      path: wtPath,
      ...(branch ? { branch } : {}),
      ...(locked ? { locked: true } : {}),
      ...(prunable ? { prunable: true } : {}),
    });
  }
  return out;
}

/** Resolve any path inside a repository or linked worktree to the physical main repository root. */
async function resolveMainRepoRoot(
  input: string,
  exec: typeof gitExec,
  realpathFn: (p: string) => Promise<string>,
): Promise<string> {
  const physical = await safeRealpath(input, realpathFn);
  try {
    const commonRaw = (
      await exec(['rev-parse', '--path-format=absolute', '--git-common-dir'], physical, GIT_READ_OPTS)
    ).stdout.trim();
    if (commonRaw) {
      const commonDir = await safeRealpath(commonRaw, realpathFn);
      if (path.basename(commonDir).toLowerCase() === '.git') {
        return await safeRealpath(path.dirname(commonDir), realpathFn);
      }
    }
  } catch {
    // Fall back to toplevel or physical input when git common dir is unavailable (e.g. mocked tests).
  }
  try {
    const topRaw = (
      await exec(['rev-parse', '--show-toplevel'], physical, GIT_READ_OPTS)
    ).stdout.trim();
    if (topRaw) return await safeRealpath(topRaw, realpathFn);
  } catch {
    // Ignore and keep physical.
  }
  return physical;
}

function isDirectManagedWorktreeChild(physicalRepo: string, physicalWorktree: string): boolean {
  const wtKey = normalizePathKey(physicalWorktree);
  for (const dirName of MANAGED_WORKTREE_DIR_NAMES) {
    const parent = normalizePathKey(path.join(physicalRepo, dirName));
    const prefix = parent + path.sep;
    if (!wtKey.startsWith(prefix)) continue;
    const rel = wtKey.slice(prefix.length);
    if (rel.length > 0 && !rel.includes(path.sep)) return true;
  }
  return false;
}

function countPorcelainEntries(porcelain: string): number {
  const fields = porcelain.split('\0');
  let count = 0;
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    count += 1;
    if (/[RC]/.test(fields[i].slice(0, 2))) i += 1;
  }
  return count;
}

async function estimateViaDuPosix(dirPath: string): Promise<{ bytes: number; approximate: boolean } | null> {
  if (process.platform === 'win32') return null;
  return new Promise((resolve) => {
    execFile(
      'du',
      ['-sk', dirPath],
      { timeout: DU_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        const match = /^\s*(\d+)/.exec(stdout);
        if (!match) {
          resolve(null);
          return;
        }
        const kb = Number(match[1]);
        if (!Number.isFinite(kb) || kb < 0) {
          resolve(null);
          return;
        }
        resolve({ bytes: kb * 1024, approximate: false });
      },
    );
  });
}

async function estimateViaBoundedWalk(
  dirPath: string,
): Promise<{ bytes: number; approximate: boolean }> {
  const deadline = Date.now() + WALK_TIME_BUDGET_MS;
  let totalBytes = 0n;
  let seen = 0;
  let approximate = false;
  const stack: string[] = [dirPath];

  while (stack.length > 0) {
    if (seen >= WALK_MAX_ENTRIES || Date.now() >= deadline) {
      approximate = true;
      break;
    }
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen >= WALK_MAX_ENTRIES || Date.now() >= deadline) {
        approximate = true;
        break;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      try {
        const stat = await fs.lstat(fullPath, { bigint: true });
        if (!stat.isSymbolicLink() && stat.isFile()) {
          totalBytes += stat.size;
        }
      } catch {
        // Ignore vanished or unreadable files.
      }
    }
  }
  const safeNum = totalBytes > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(totalBytes);
  return { bytes: safeNum, approximate };
}

export async function estimateDirectoryDiskBytes(
  dirPath: string,
): Promise<{ bytes: number; approximate: boolean } | null> {
  const key = normalizePathKey(dirPath);
  const now = Date.now();
  const cached = sizeCache.get(key);
  if (cached && cached.expiresAt > now) {
    return { bytes: cached.bytes, approximate: cached.approximate };
  }
  try {
    const stat = await fs.lstat(dirPath, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const result = (await estimateViaDuPosix(dirPath)) ?? (await estimateViaBoundedWalk(dirPath));
  sizeCache.set(key, {
    bytes: result.bytes,
    approximate: result.approximate,
    expiresAt: now + DISK_CACHE_TTL_MS,
  });
  return result;
}

export function invalidateWorktreeSizeCache(dirPath?: string): void {
  if (!dirPath) {
    sizeCache.clear();
    return;
  }
  sizeCache.delete(normalizePathKey(dirPath));
}

export interface IdleCleanupDeps {
  gitExec?: typeof gitExec;
  realpath?: (p: string) => Promise<string>;
  readActiveSessionPaths?: () => Promise<Array<{ path: string; running: boolean }>>;
  loadLiveSessionKeys?: (contextPath?: string) => Promise<LiveSessionPathKeys>;
  listFailedRecyclePaths?: () => Promise<string[]>;
  listKeptRecyclePaths?: () => Promise<string[]>;
  hasKeepSentinel?: (p: string) => boolean;
  hasActiveGitOperation?: (wtPath: string) => Promise<boolean>;
  estimateDiskBytes?: (p: string) => Promise<{ bytes: number; approximate: boolean } | null>;
  now?: () => number;
  readDefaultRef?: (baseRepo: string) => Promise<string | undefined>;
  captureRecoverySnapshot?: (wtPath: string, ref: string) => Promise<void>;
  removeDirectoryFallback?: (wtPath: string) => Promise<void>;
  withLock?: <T>(wtPath: string, fn: () => Promise<T>) => Promise<T>;
  withLegacyGuard?: <T>(fn: (isHeld: () => boolean) => Promise<T>) => Promise<T>;
  listKnownBaseRepos?: () => Promise<string[]>;
  isMacOs?: boolean;
}

async function defaultReadActiveSessionPaths(): Promise<Array<{ path: string; running: boolean }>> {
  const db = getDbClient();
  if (!db.readLocalWorktreeReferences) throw new Error('Active worktree references unavailable');
  const refs = await db.readLocalWorktreeReferences();
  const out: Array<{ path: string; running: boolean }> = [];
  for (const ref of refs) {
    if (ref.status === 'archived' || ref.status === 'deleted') continue;
    const running = ref.status === 'running';
    if (ref.worktreePath) out.push({ path: ref.worktreePath, running });
    if (ref.workingDir) out.push({ path: ref.workingDir, running });
  }
  return out;
}

async function defaultListFailedRecyclePaths(): Promise<string[]> {
  try {
    const records = await listRecycleRecords();
    return records
      .filter(
        (record) =>
          !['removed', 'restoring', 'restored'].includes(record.phase) &&
          !record.meta.ephemeral &&
          record.retryPolicy?.state !== 'kept' &&
          (record.attempts > 0 || !!record.reason),
      )
      .map((record) => record.meta.path);
  } catch {
    return [];
  }
}

async function defaultListKeptRecyclePaths(): Promise<string[]> {
  try {
    const records = await listRecycleRecords();
    return records
      .filter((record) => record.retryPolicy?.state === 'kept' || record.phase === 'restoring')
      .map((record) => record.meta.path);
  } catch {
    return [];
  }
}

async function resolveFallbackDefaultRef(
  exec: typeof gitExec,
  physicalRepo: string,
  readDefaultRef?: (repo: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const originRef = readDefaultRef
    ? await readDefaultRef(physicalRepo).catch(() => undefined)
    : await readOriginDefaultBranch(physicalRepo).catch(() => undefined);
  if (originRef) return originRef;
  for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
    try {
      await exec(['rev-parse', '--verify', `${candidate}^{commit}`], physicalRepo, GIT_READ_OPTS);
      return candidate;
    } catch {
      // Try next fallback ref.
    }
  }
  return undefined;
}

async function computeIdleDays(
  wtPath: string,
  exec: typeof gitExec,
  nowMs: number,
): Promise<number> {
  let latestMs = 0;
  try {
    const stat = await fs.lstat(wtPath, { bigint: true });
    latestMs = Math.max(latestMs, Number(stat.mtimeMs));
  } catch {
    // Ignore missing dir stat.
  }
  try {
    const gitLinkStat = await fs.lstat(path.join(wtPath, '.git'), { bigint: true });
    latestMs = Math.max(latestMs, Number(gitLinkStat.mtimeMs));
  } catch {
    // Ignore.
  }
  try {
    const { stdout } = await exec(['log', '-1', '--format=%ct'], wtPath, GIT_READ_OPTS);
    const sec = Number(stdout.trim());
    if (Number.isFinite(sec) && sec > 0) {
      latestMs = Math.max(latestMs, sec * 1000);
    }
  } catch {
    // Ignore.
  }
  if (latestMs <= 0) return 0;
  return Math.max(0, Math.floor((nowMs - latestMs) / MS_PER_DAY));
}

export async function listWorktreeCleanupCandidates(
  baseRepo: string,
  deps?: IdleCleanupDeps,
): Promise<WorktreeCleanupCandidatesResponse> {
  const exec = deps?.gitExec ?? gitExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const readActive = deps?.readActiveSessionPaths ?? defaultReadActiveSessionPaths;
  const loadLiveKeys =
    deps?.loadLiveSessionKeys ??
    (deps?.readActiveSessionPaths
      ? undefined
      : (contextPath?: string) => loadLiveSessionPathKeys({ contextPath }));
  const readFailed = deps?.listFailedRecyclePaths ?? defaultListFailedRecyclePaths;
  const readKept = deps?.listKeptRecyclePaths ?? defaultListKeptRecyclePaths;
  const checkKeep = deps?.hasKeepSentinel ?? hasKeepSentinel;
  const checkActiveGitOp =
    deps?.hasActiveGitOperation ??
    (deps?.gitExec ? async () => false : hasActiveGitOperation);
  const estimateDisk = deps?.estimateDiskBytes ?? estimateDirectoryDiskBytes;
  const nowMs = deps?.now?.() ?? Date.now();

  const physicalRepo = await resolveMainRepoRoot(baseRepo, exec, realpathFn);
  const repoRootKey = normalizePathKey(physicalRepo);

  const [worktreesRes, activeEntriesRaw, liveSessionKeys, failedPathsRaw, keptPathsRaw, defaultRef] =
    await Promise.all([
      exec(['worktree', 'list', '--porcelain', '-z'], physicalRepo, GIT_READ_OPTS),
      readActive().catch(() => [] as Array<{ path: string; running: boolean }>),
      loadLiveKeys ? loadLiveKeys(physicalRepo) : Promise.resolve(undefined),
      readFailed(),
      readKept(),
      resolveFallbackDefaultRef(exec, physicalRepo, deps?.readDefaultRef),
    ]);

  const parsed = parsePorcelainWorktrees(worktreesRes.stdout, repoRootKey);
  const deduped: Array<{ physical: string; key: string; branch?: string; locked: boolean }> = [];
  const seenKeys = new Set<string>([repoRootKey]);
  for (const item of parsed) {
    const physical = await safeRealpath(item.path, realpathFn);
    const key = normalizePathKey(physical);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push({ physical, key, branch: item.branch, locked: item.locked === true });
  }

  const resolveKey = async (p: string): Promise<string> => {
    if (deps?.realpath) return normalizePathKey(await safeRealpath(p, realpathFn));
    return physicalWorktreeKey(p).catch(() => normalizePathKey(p));
  };

  const activeResolved = await mapBounded(activeEntriesRaw, 16, async (entry) => ({
    key: await resolveKey(entry.path),
    running: entry.running,
  }));
  const failedKeySet = new Set(await mapBounded(failedPathsRaw, 16, resolveKey));
  const keptKeySet = new Set(await mapBounded(keptPathsRaw, 16, resolveKey));

  const items = await mapBounded(deduped, PROBE_CONCURRENCY, async (entry): Promise<WorktreeCleanupCandidate> => {
    let dirExists = true;
    let isSymlink = false;
    try {
      const st = await fs.lstat(entry.physical, { bigint: true });
      isSymlink = st.isSymbolicLink();
      dirExists = st.isDirectory() && !isSymlink;
    } catch {
      dirExists = false;
    }

    const managed = !isSymlink && isDirectManagedWorktreeChild(physicalRepo, entry.physical);
    const keepSentinel = (dirExists && checkKeep(entry.physical)) || keptKeySet.has(entry.key);
    const matchingActive = activeResolved.filter(
      (a) => a.key === entry.key || a.key.startsWith(`${entry.key}${path.sep}`),
    );
    const hasRunningSession = matchingActive.some((a) => a.running);
    const referencedByLiveAuthority =
      liveSessionKeys !== undefined
        ? hasLiveSessionReference({ path: entry.physical }, liveSessionKeys)
        : false;
    const hasActiveSession = matchingActive.length > 0 || referencedByLiveAuthority;
    const failedRecycle = failedKeySet.has(entry.key);

    let dirtyFiles = 0;
    let merged = false;
    let unpushedCommits = 0;
    if (dirExists) {
      try {
        const statusRes = await exec(
          ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'],
          entry.physical,
          GIT_READ_OPTS,
        );
        dirtyFiles = countPorcelainEntries(statusRes.stdout);
      } catch {
        // Fail-closed: if git status fails, treat as dirty so we never classify as safe.
        dirtyFiles = 1;
      }

      if (dirtyFiles === 0) {
        try {
          if (await checkActiveGitOp(entry.physical)) {
            dirtyFiles = 1;
          }
        } catch {
          // Fail-closed if operation inspection fails.
          dirtyFiles = 1;
        }
      }

      if (defaultRef) {
        try {
          await exec(['merge-base', '--is-ancestor', 'HEAD', defaultRef], entry.physical, GIT_READ_OPTS);
          merged = true;
        } catch {
          merged = false;
        }
      }

      if (!merged) {
        // Check against configured upstream first, otherwise against defaultRef.
        let compareRef: string | undefined;
        try {
          const up = await exec(
            ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
            entry.physical,
            GIT_READ_OPTS,
          );
          compareRef = up.stdout.trim() || defaultRef;
        } catch {
          compareRef = defaultRef;
        }
        if (compareRef) {
          try {
            const countRes = await exec(
              ['rev-list', '--count', `${compareRef}..HEAD`],
              entry.physical,
              GIT_READ_OPTS,
            );
            const count = Number(countRes.stdout.trim());
            unpushedCommits = Number.isFinite(count) && count >= 0 ? count : 1;
          } catch {
            // Fail-closed when unpushed count cannot be proven.
            unpushedCommits = 1;
          }
        } else {
          unpushedCommits = 1;
        }
      }
    }

    const [sizeEst, idleDays] = await Promise.all([
      dirExists ? estimateDisk(entry.physical) : Promise.resolve({ bytes: 0, approximate: false }),
      dirExists ? computeIdleDays(entry.physical, exec, nowMs) : Promise.resolve(0),
    ]);

    let category: WorktreeCleanupCandidate['category'];
    let protectedReason: WorktreeCleanupCandidate['protectedReason'];
    if (hasActiveSession) {
      category = 'protected';
      protectedReason = hasRunningSession ? 'running-session' : 'active-session';
    } else if (entry.locked) {
      category = 'protected';
      protectedReason = 'locked';
    } else if (keepSentinel) {
      category = 'protected';
      protectedReason = 'keep-sentinel';
    } else if (managed && dirtyFiles === 0 && (merged || unpushedCommits === 0)) {
      category = 'safe';
    } else {
      category = 'caution';
    }

    return {
      path: entry.physical,
      name: entry.branch ?? path.basename(entry.physical),
      ...(entry.branch ? { branch: entry.branch } : {}),
      managed,
      category,
      ...(sizeEst ? { sizeBytes: sizeEst.bytes, sizeApproximate: sizeEst.approximate } : {}),
      dirtyFiles,
      unpushedCommits,
      merged,
      hasKeepSentinel: keepSentinel,
      failedRecycle,
      idleDays,
      ...(protectedReason ? { protectedReason } : {}),
    };
  });

  // Sort each category by largest disk usage first so heavy offenders float to the top.
  const order: Record<WorktreeCleanupCandidate['category'], number> = {
    safe: 0,
    caution: 1,
    protected: 2,
  };
  items.sort((a, b) => {
    if (order[a.category] !== order[b.category]) return order[a.category] - order[b.category];
    return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
  });

  let totalIdleBytes = 0;
  let safeReclaimableBytes = 0;
  for (const item of items) {
    if (item.category !== 'protected') {
      totalIdleBytes += item.sizeBytes ?? 0;
      if (item.category === 'safe') safeReclaimableBytes += item.sizeBytes ?? 0;
    }
  }

  return {
    baseRepo: physicalRepo,
    items,
    totalIdleBytes,
    safeReclaimableBytes,
    isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
  };
}

export async function cleanupIdleWorktrees(
  req: WorktreeDirectCleanupRequest,
  deps?: IdleCleanupDeps,
): Promise<WorktreeDirectCleanupResult> {
  const exec = deps?.gitExec ?? gitExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const withLock = deps?.withLock ?? withWorktreeResourceLock;
  const withLegacyGuard =
    deps?.withLegacyGuard ??
    (deps?.gitExec ? <T>(fn: (isHeld: () => boolean) => Promise<T>) => fn(() => true) : withLegacyWorktreeRuntimeGuard);
  const checkActiveGitOp =
    deps?.hasActiveGitOperation ??
    (deps?.gitExec ? async () => false : hasActiveGitOperation);
  const allowUnpushed = req.allowUnpushed === true;
  const deleteMergedBranches = req.deleteMergedBranches !== false;

  const listing = await listWorktreeCleanupCandidates(req.baseRepo, deps);
  const physicalRepo = listing.baseRepo;
  const byKey = new Map(listing.items.map((item) => [normalizePathKey(item.path), item]));

  const requestedKeys = [...new Set(
    await mapBounded(req.paths, 16, async (p) => normalizePathKey(await safeRealpath(p, realpathFn))),
  )];

  const cleanStaleStoreRecords = async (targetKey: string) => {
    try {
      for (const meta of store.getAll()) {
        const metaKey = normalizePathKey(await safeRealpath(meta.path, realpathFn));
        if (metaKey === targetKey) {
          await store.del(meta.sessionId);
        }
      }
    } catch {
      // Non-fatal: store sync cleanup failure does not undo directory removal.
    }
  };

  const results: WorktreeDirectCleanupItemResult[] = [];
  let removedCount = 0;
  let reclaimedBytes = 0;

  await withLegacyGuard(async (isLegacyGuardHeld) => {
    for (const targetKey of requestedKeys) {
      if (!isLegacyGuardHeld()) {
        results.push({
          path: targetKey,
          name: path.basename(targetKey),
          ok: false,
          reclaimedBytes: 0,
          skippedReason: 'failed',
        });
        continue;
      }

      const candidate = byKey.get(targetKey);
      if (!candidate) {
        results.push({
          path: targetKey,
          name: path.basename(targetKey),
          ok: false,
          reclaimedBytes: 0,
          skippedReason: 'missing',
        });
        continue;
      }

      if (!candidate.managed) {
        results.push({
          path: candidate.path,
          name: candidate.name,
          ok: false,
          reclaimedBytes: 0,
          skippedReason: 'not-managed',
        });
        continue;
      }

      let itemResult: WorktreeDirectCleanupItemResult;
      try {
        itemResult = await withLock(candidate.path, async (): Promise<WorktreeDirectCleanupItemResult> => {
          if (!isLegacyGuardHeld()) {
            return { path: candidate.path, name: candidate.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
          }
          // Re-verify all safety gates inside the worktree resource lock.
          const freshListing = await listWorktreeCleanupCandidates(physicalRepo, deps);
          const fresh = freshListing.items.find((item) => normalizePathKey(item.path) === targetKey);
          if (!fresh) {
            return { path: candidate.path, name: candidate.name, ok: false, reclaimedBytes: 0, skippedReason: 'missing' };
          }
          if (!fresh.managed || !isDirectManagedWorktreeChild(physicalRepo, fresh.path)) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'not-managed' };
          }
          if (fresh.category === 'protected') {
            return {
              path: fresh.path,
              name: fresh.name,
              ok: false,
              reclaimedBytes: 0,
              skippedReason:
                fresh.protectedReason === 'locked'
                  ? 'locked'
                  : fresh.hasKeepSentinel
                    ? 'keep-sentinel'
                    : 'active-session',
            };
          }
          if (fresh.dirtyFiles > 0) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'dirty' };
          }
          if (fresh.unpushedCommits > 0 && !allowUnpushed) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'unpushed' };
          }

          // If removing a managed worktree with unpushed commits, snapshot its state to a recovery ref first.
          if (fresh.unpushedCommits > 0) {
            const snapshotRef = `refs/cindy/worktree-recovery/direct-cleanup/${randomUUID()}`;
            try {
              if (deps?.captureRecoverySnapshot) {
                await deps.captureRecoverySnapshot(fresh.path, snapshotRef);
              } else {
                await captureWorktreeContent(fresh.path, snapshotRef, {
                  includeUntracked: true,
                  captureConflictState: true,
                });
              }
            } catch (err) {
              log.warn('direct cleanup snapshot failed; aborting removal', {
                path: fresh.path,
                error: err instanceof Error ? err.message : String(err),
              });
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
            }
          }

          // Verify directory is still a real non-symlink directory & clean right before deletion (tightens TOCTOU).
          try {
            const st = await fs.lstat(fresh.path, { bigint: true });
            if (st.isSymbolicLink() || !st.isDirectory()) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'not-managed' };
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              await exec(['worktree', 'prune'], physicalRepo, GIT_READ_OPTS).catch(() => undefined);
              await cleanStaleStoreRecords(targetKey);
              return { path: fresh.path, name: fresh.name, ok: true, reclaimedBytes: 0 };
            }
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
          }

          const checkCleanNow = async (): Promise<boolean> => {
            try {
              const statusRes = await exec(
                ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'],
                fresh.path,
                GIT_READ_OPTS,
              );
              if (countPorcelainEntries(statusRes.stdout) > 0) return false;
              if (await checkActiveGitOp(fresh.path)) return false;
              return true;
            } catch {
              return false;
            }
          };

          if (!(await checkCleanNow())) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'dirty' };
          }

          // Prefer Multibox when enabled, otherwise non-forced `git worktree remove` so git itself
          // refuses locked or newly dirtied trees instead of silently destroying files.
          let removed = false;
          try {
            const useMultibox = !deps?.gitExec
              && (await shouldUseMultibox(physicalRepo, { purpose: 'remove' }));
            if (useMultibox) {
              await exec(buildMultiboxRemoveArgs(fresh.path, { force: false }), physicalRepo);
            } else {
              await exec(['worktree', 'remove', fresh.path], physicalRepo);
            }
            removed = true;
          } catch {
            // Fallback physical removal ONLY if the directory is still a direct managed non-symlink child
            // AND confirmed clean (e.g. broken .git link or stale lock-free leftover). Never delete dirty/locked dirs.
            if (isDirectManagedWorktreeChild(physicalRepo, fresh.path) && (await checkCleanNow())) {
              try {
                const st = await fs.lstat(fresh.path, { bigint: true });
                if (!st.isSymbolicLink() && st.isDirectory()) {
                  if (deps?.removeDirectoryFallback) {
                    await deps.removeDirectoryFallback(fresh.path);
                  } else {
                    await fs.rm(fresh.path, { recursive: true, force: true });
                  }
                  await exec(['worktree', 'prune'], physicalRepo, GIT_READ_OPTS).catch(() => undefined);
                  removed = true;
                }
              } catch (rmErr) {
                log.warn('direct cleanup fallback rm failed', {
                  path: fresh.path,
                  error: rmErr instanceof Error ? rmErr.message : String(rmErr),
                });
              }
            }
          }

          if (!removed) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
          }

          invalidateWorktreeSizeCache(fresh.path);
          await cleanStaleStoreRecords(targetKey);

          // Optionally delete associated merged managed branch with safe `-d`.
          let branchDeleted = false;
          if (
            deleteMergedBranches &&
            fresh.branch &&
            CINDY_BRANCH_PATTERN.test(fresh.branch) &&
            (fresh.merged || fresh.unpushedCommits === 0)
          ) {
            try {
              await exec(['branch', '-d', fresh.branch], physicalRepo, GIT_READ_OPTS);
              branchDeleted = true;
            } catch {
              // Safe `-d` refused (e.g. unmerged commits); keep branch intact.
            }
          }

          return {
            path: fresh.path,
            name: fresh.name,
            ok: true,
            reclaimedBytes: fresh.sizeBytes ?? 0,
            ...(branchDeleted ? { branchDeleted } : {}),
          };
        });
      } catch (err) {
        log.warn('direct cleanup failed to acquire worktree lock', {
          path: candidate.path,
          error: err instanceof Error ? err.message : String(err),
        });
        itemResult = {
          path: candidate.path,
          name: candidate.name,
          ok: false,
          reclaimedBytes: 0,
          skippedReason: 'failed',
        };
      }

      results.push(itemResult);
      if (itemResult.ok) {
        removedCount += 1;
        reclaimedBytes += itemResult.reclaimedBytes;
      }
    }
  });

  return { removedCount, reclaimedBytes, results };
}

/* ============================================================================
 * Optional Auto-Cleanup Policy Store (override-only persistence)
 * ========================================================================== */

interface AutoCleanupPolicyStoreShape {
  overrides: WorktreeAutoCleanupPolicyPatch;
}

let policyStore: Store<AutoCleanupPolicyStoreShape> | null = null;

function getPolicyStore(): Store<AutoCleanupPolicyStoreShape> {
  if (policyStore) return policyStore;
  policyStore = new Store<AutoCleanupPolicyStoreShape>({
    name: 'worktree-cleanup-policy',
    defaults: { overrides: {} },
    schema: {
      overrides: { type: 'object' },
    },
    clearInvalidConfig: true,
  });
  return policyStore;
}

export function _setWorktreeAutoCleanupPolicyStoreForTest(
  mockStore: Store<AutoCleanupPolicyStoreShape> | null,
): void {
  policyStore = mockStore;
}

function isValidIdleDays(value: unknown): value is WorktreeAutoCleanupDays {
  return typeof value === 'number' && (WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS as readonly number[]).includes(value);
}

export function getWorktreeAutoCleanupPolicy(): WorktreeAutoCleanupPolicy {
  const raw = getPolicyStore().get('overrides', {});
  const overrides = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = typeof overrides.enabled === 'boolean'
    ? overrides.enabled
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.enabled;
  const idleDays = isValidIdleDays(overrides.idleDays)
    ? overrides.idleDays
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.idleDays;
  const deleteMergedBranches = typeof overrides.deleteMergedBranches === 'boolean'
    ? overrides.deleteMergedBranches
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.deleteMergedBranches;
  const customized =
    typeof overrides.enabled === 'boolean' ||
    isValidIdleDays(overrides.idleDays) ||
    typeof overrides.deleteMergedBranches === 'boolean';
  return { enabled, idleDays, deleteMergedBranches, customized };
}

export function setWorktreeAutoCleanupPolicy(
  patch: WorktreeAutoCleanupPolicyPatch,
): WorktreeAutoCleanupPolicy {
  const currentRaw = getPolicyStore().get('overrides', {});
  const next: WorktreeAutoCleanupPolicyPatch = {
    ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? currentRaw : {}),
  };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (isValidIdleDays(patch.idleDays)) next.idleDays = patch.idleDays;
  if (typeof patch.deleteMergedBranches === 'boolean') {
    next.deleteMergedBranches = patch.deleteMergedBranches;
  }
  getPolicyStore().set('overrides', next);
  return getWorktreeAutoCleanupPolicy();
}

/* ============================================================================
 * Cross-Repo Storage Overview & Background Auto-Cleanup Sweep
 * ========================================================================== */

async function defaultListKnownBaseRepos(): Promise<string[]> {
  const candidates = new Set<string>();
  for (const meta of store.getAll()) {
    if (meta.baseRepo) candidates.add(meta.baseRepo);
  }
  try {
    for (const record of await listRecycleRecords()) {
      if (record.meta.baseRepo) candidates.add(record.meta.baseRepo);
    }
  } catch {
    // Ignore journal unavailability.
  }
  try {
    const db = getDbClient();
    if (db.readLocalWorktreeReferences) {
      for (const ref of await db.readLocalWorktreeReferences()) {
        const rawDir = ref.worktreePath || ref.workingDir;
        if (!rawDir) continue;
        // Skip Cindy's standalone dialogue directories (non-Git).
        const normalized = rawDir.replace(/\\/g, '/');
        if (normalized.includes('/dialogues/')) continue;
        // Recover repo root if path is inside `.cindy-worktrees/<name>` or `.xdt-worktrees/<name>`.
        let candidate = rawDir;
        for (const dirName of MANAGED_WORKTREE_DIR_NAMES) {
          const idx = normalized.indexOf(`/${dirName}/`);
          if (idx > 0) {
            candidate = rawDir.slice(0, idx);
            break;
          }
        }
        candidates.add(normalizePathKey(candidate));
      }
    }
  } catch {
    // Ignore DB unavailability.
  }
  return [...candidates].slice(0, MAX_OVERVIEW_REPOS);
}

export async function listWorktreeStorageOverview(
  deps?: IdleCleanupDeps,
): Promise<WorktreeStorageOverviewResponse> {
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const exec = deps?.gitExec ?? gitExec;
  const rawRepos = await (deps?.listKnownBaseRepos ?? defaultListKnownBaseRepos)();

  const uniqueRoots: string[] = [];
  const seenKeys = new Set<string>();
  for (const raw of rawRepos) {
    try {
      const repoRoot = await resolveMainRepoRoot(raw, exec, realpathFn);
      const key = normalizePathKey(repoRoot);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      uniqueRoots.push(repoRoot);
    } catch {
      // Skip deleted or non-git directories.
    }
  }

  const perRepo = await mapBounded(
    uniqueRoots,
    OVERVIEW_REPO_CONCURRENCY,
    async (repoRoot): Promise<WorktreeRepoStorageOverview | null> => {
      try {
        const listing = await listWorktreeCleanupCandidates(repoRoot, deps);
        const safeItems = listing.items.filter((i) => i.category === 'safe');
        const idleItems = listing.items.filter((i) => i.category !== 'protected');
        // Exclude repos with no idle worktrees so the Settings overview never contradicts "No idle worktrees".
        if (idleItems.length === 0) return null;
        const activeCount = listing.items.length - idleItems.length;
        return {
          baseRepo: listing.baseRepo,
          name: path.basename(listing.baseRepo),
          idleCount: idleItems.length,
          safeCount: safeItems.length,
          activeCount,
          totalIdleBytes: listing.totalIdleBytes,
          safeReclaimableBytes: listing.safeReclaimableBytes,
          safePaths: safeItems.map((i) => i.path),
        };
      } catch {
        return null;
      }
    },
  );

  const repos = perRepo
    .filter((item): item is WorktreeRepoStorageOverview => item !== null)
    .sort((a, b) => b.totalIdleBytes - a.totalIdleBytes);

  const totalIdleBytes = repos.reduce((sum, r) => sum + r.totalIdleBytes, 0);
  const safeReclaimableBytes = repos.reduce((sum, r) => sum + r.safeReclaimableBytes, 0);

  return {
    repos,
    totalIdleBytes,
    safeReclaimableBytes,
    isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
  };
}

let autoCleanupInFlight: Promise<number> | null = null;
let autoCleanupDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Schedule a short debounced auto-cleanup sweep after user enables/edits the policy,
 * giving them time to choose retention days (e.g. 30d) before any deletion starts.
 */
export function scheduleIdleWorktreeAutoCleanupAfterPolicyChange(delayMs = 15_000): void {
  if (autoCleanupDebounceTimer) {
    clearTimeout(autoCleanupDebounceTimer);
    autoCleanupDebounceTimer = null;
  }
  if (!getWorktreeAutoCleanupPolicy().enabled) return;
  autoCleanupDebounceTimer = setTimeout(() => {
    autoCleanupDebounceTimer = null;
    void runIdleWorktreeAutoCleanupIfEnabled().catch(() => undefined);
  }, delayMs);
  autoCleanupDebounceTimer.unref?.();
}

/**
 * Low-priority background auto-cleanup sweep.
 * No-ops immediately when disabled; re-checks live policy before each repo so toggling OFF
 * or raising `idleDays` immediately stops/adjusts an in-flight sweep.
 */
export async function runIdleWorktreeAutoCleanupIfEnabled(
  deps?: IdleCleanupDeps,
): Promise<number> {
  const initialPolicy = getWorktreeAutoCleanupPolicy();
  if (!initialPolicy.enabled) return 0;
  if (autoCleanupInFlight) return autoCleanupInFlight;

  const task = (async () => {
    let totalRemoved = 0;
    try {
      const overview = await listWorktreeStorageOverview(deps);
      for (const repo of overview.repos) {
        const livePolicy = getWorktreeAutoCleanupPolicy();
        if (!livePolicy.enabled) break;
        if (repo.safeCount === 0) continue;
        const listing = await listWorktreeCleanupCandidates(repo.baseRepo, deps);
        const eligiblePaths = listing.items
          .filter((item) => item.category === 'safe' && item.idleDays >= livePolicy.idleDays)
          .map((item) => item.path);
        if (eligiblePaths.length === 0) continue;
        const recheckedPolicy = getWorktreeAutoCleanupPolicy();
        if (!recheckedPolicy.enabled) break;
        const res = await runWithLowPriorityGit(() =>
          cleanupIdleWorktrees(
            {
              baseRepo: repo.baseRepo,
              paths: eligiblePaths,
              allowUnpushed: false,
              deleteMergedBranches: recheckedPolicy.deleteMergedBranches,
            },
            deps,
          ),
        );
        totalRemoved += res.removedCount;
      }
      if (totalRemoved > 0) {
        log.info('idle worktree auto-cleanup completed', {
          totalRemoved,
          idleDays: getWorktreeAutoCleanupPolicy().idleDays,
        });
      }
    } catch (err) {
      log.warn('idle worktree auto-cleanup skipped due to error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return totalRemoved;
  })();

  autoCleanupInFlight = task.finally(() => {
    autoCleanupInFlight = null;
  });
  return autoCleanupInFlight;
}
