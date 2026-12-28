import { ownsManagedBranch } from '../../shared/managedWorktreeBranches.js';
import * as store from './worktreeStore.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeWorkspaceClutterTier,
  type WorkspaceClutterSummary,
} from '../../shared/worktreeWorkspaceClutter';
import { getDbClient } from '../localDb/client/current';
import { isExistingDirectory, resolveExistingDirectory } from './existingDirectory';
import { gitExec } from './gitExec';
import { estimateDirectoryDiskBytes, readLastWorktreeSizeEstimate } from './idleWorktreeCleanup';
import { listRecycleRecords } from './recycleJournal';

export interface WorkspaceClutterDeps {
  gitExec?: typeof gitExec;
  readActiveWorktreePaths?: () => Promise<string[]>;
  listFailedRecyclePaths?: () => Promise<string[]>;
  realpath?: (p: string) => Promise<string>;
  resolveCheckout?: (p: string) => Promise<string | null>;
  estimateDiskBytes?: (p: string) => Promise<{ bytes: number; approximate: boolean; measuredAt?: number } | null>;
  includeSizeTimestamp?: boolean;
}

const CINDY_BRANCH_PATTERN = /^(?:cindy|xdt)\/[^/]+$/;
const MAX_PROTECTED_PATHS_IN_SUMMARY = 100;
const REALPATH_CONCURRENCY = 16;

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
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

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function parseLinkedWorktreePaths(porcelain: string, repoRootKey: string): string[] {
  const paths: string[] = [];
  const nul = porcelain.includes('\0');
  for (const rawLine of nul ? porcelain.split('\0') : porcelain.split(/\r?\n/)) {
    if (!rawLine.startsWith('worktree ')) continue;
    const rawPath = rawLine.slice('worktree '.length);
    const wtPath = nul ? rawPath : rawPath.trim();
    if (!wtPath) continue;
    if (normalizePathKey(wtPath) === repoRootKey) continue;
    paths.push(wtPath);
  }
  return paths;
}

async function defaultReadActiveWorktreePaths(): Promise<string[]> {
  const db = getDbClient();
  if (!db.readLocalWorktreeReferences) throw new Error('Active worktree references unavailable');
  const refs = await db.readLocalWorktreeReferences();
  const out: string[] = [];
  for (const ref of refs) {
    if (ref.status === 'archived' || ref.status === 'deleted') continue;
    if (ref.worktreePath) out.push(ref.worktreePath);
    if (ref.workingDir) out.push(ref.workingDir);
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

export async function readWorkspaceClutterSummary(
  baseRepo: string,
  deps?: WorkspaceClutterDeps,
): Promise<WorkspaceClutterSummary> {
  const exec = deps?.gitExec ?? gitExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const readActive = deps?.readActiveWorktreePaths ?? defaultReadActiveWorktreePaths;
  const readFailedRecycles = deps?.listFailedRecyclePaths ?? defaultListFailedRecyclePaths;

  let physicalRepo: string;
  if (deps?.realpath) {
    physicalRepo = await deps.realpath(baseRepo);
  } else {
    const resolved = await resolveExistingDirectory(baseRepo);
    if (!resolved) {
      throw Object.assign(new Error(`Repository directory does not exist: ${baseRepo}`), { code: 'ENOENT' });
    }
    physicalRepo = resolved;
  }
  const repoRootKey = normalizePathKey(physicalRepo);

  const [branchesRes, worktreesRes, activePathsRaw, failedRecyclePathsRaw] = await Promise.all([
    exec(['for-each-ref', '--format=%(refname)', 'refs/heads'], physicalRepo, {
      timeoutMs: 5_000,
    }),
    exec(['worktree', 'list', '--porcelain', ...(deps?.resolveCheckout ? ['-z'] : [])], physicalRepo, {
      timeoutMs: 5_000,
    }),
    readActive(),
    readFailedRecycles(),
  ]);

  const branchNames = branchesRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((ref) => (ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref));
  const localBranchCount = branchNames.length;
  const managed = new Set(branchNames.filter((name) => CINDY_BRANCH_PATTERN.test(name)));
  if (!deps?.resolveCheckout && !deps?.gitExec) {
    const local = new Set(branchNames);
    for (const meta of store.getAll()) {
      if (!meta.managedBranch || meta.pendingCommit || meta.activatingBranch || meta.backgroundCheckoutPending ||
          normalizePathKey(meta.baseRepo) !== repoRootKey || !local.has(meta.branch) || !ownsManagedBranch(meta)) continue;
      const attached = await exec(['symbolic-ref', '--quiet', 'HEAD'], meta.path, { timeoutMs: 5000 }).catch(() => null);
      if (attached?.stdout.trim() === 'refs/heads/' + meta.branch) managed.add(meta.branch);
    }
  }
  const cindyBranchCount = managed.size;

  const rawLinkedPaths = parseLinkedWorktreePaths(worktreesRes.stdout, repoRootKey);
  const linkedEntries = await mapBounded(
    [...new Set(rawLinkedPaths)],
    REALPATH_CONCURRENCY,
    async (raw) => {
      const physical = deps?.resolveCheckout
        ? await deps.resolveCheckout(raw) : await safeRealpath(raw, realpathFn);
      return physical === null ? null : { raw, physical, key: normalizePathKey(physical) };
    },
  );
  const seenKeys = new Set<string>([repoRootKey]);
  const linkedWorktrees: Array<{ raw: string; physical: string; key: string }> = [];
  for (const entry of linkedEntries) {
    if (!entry || seenKeys.has(entry.key)) continue;
    seenKeys.add(entry.key);
    linkedWorktrees.push(entry);
  }

  const activeKeys = await mapBounded(
    [...new Set(activePathsRaw)],
    REALPATH_CONCURRENCY,
    async (p) => normalizePathKey(await safeRealpath(p, realpathFn)),
  );

  const protectedWorktreePaths: string[] = [];
  const idleWorktreePaths: string[] = [];
  let activeWorktreeCount = 0;
  for (const wt of linkedWorktrees) {
    if (
      activeKeys.some((active) => active === wt.key || active.startsWith(`${wt.key}${path.sep}`))
    ) {
      activeWorktreeCount += 1;
      if (protectedWorktreePaths.length < MAX_PROTECTED_PATHS_IN_SUMMARY) {
        protectedWorktreePaths.push(wt.physical);
      }
    } else {
      idleWorktreePaths.push(wt.physical);
    }
  }

  const worktreeCount = linkedWorktrees.length;
  const idleWorktreeCount = Math.max(0, worktreeCount - activeWorktreeCount);

  const estimateFn = deps?.estimateDiskBytes ?? (!deps?.gitExec ? (directory: string) => estimateDirectoryDiskBytes(directory, 'cache-only') : undefined);
  let estimatedIdleBytes: number | undefined;
  let measuredCount = 0;
  let sizeMeasuredAt: number | undefined;
  if (estimateFn && idleWorktreePaths.length > 0) {
    const sizes = await mapBounded(idleWorktreePaths.slice(0, 20), 4, async (wtPath) => {
      try {
        return await estimateFn(wtPath);
      } catch {
        return null;
      }
    });
    for (const estimate of sizes) {
      if (!estimate) continue;
      measuredCount += 1;
      estimatedIdleBytes = (estimatedIdleBytes ?? 0) + estimate.bytes;
      if (estimate.measuredAt !== undefined) sizeMeasuredAt = Math.min(sizeMeasuredAt ?? Infinity, estimate.measuredAt);
    }
  }

  const cindyManagedPrefix =
    normalizePathKey(path.join(physicalRepo, '.cindy-worktrees')) + path.sep;
  const xdtManagedPrefix = normalizePathKey(path.join(physicalRepo, '.xdt-worktrees')) + path.sep;
  const linkedKeySet = new Set(linkedWorktrees.map((w) => w.key));
  const failedKeys = new Set<string>();
  for (const rawFailed of failedRecyclePathsRaw) {
    const physical = await safeRealpath(rawFailed, realpathFn);
    const key = normalizePathKey(physical);
    if (
      linkedKeySet.has(key) ||
      key.startsWith(cindyManagedPrefix) ||
      key.startsWith(xdtManagedPrefix)
    ) {
      failedKeys.add(key);
    }
  }
  const failedCleanupCount = failedKeys.size;

  const tier =
    activeWorktreeCount > MAX_PROTECTED_PATHS_IN_SUMMARY
      ? 'healthy'
      : computeWorkspaceClutterTier({
          localBranchCount,
          cindyBranchCount,
          idleWorktreeCount,
          failedCleanupCount,
        });

  return {
    localBranchCount,
    cindyBranchCount,
    worktreeCount,
    idleWorktreeCount,
    activeWorktreeCount,
    failedCleanupCount,
    protectedWorktreePaths,
    ...(estimatedIdleBytes !== undefined ? { estimatedIdleBytes } : {}),
    ...(deps?.includeSizeTimestamp ? { measuredCount } : {}),
    ...(deps?.includeSizeTimestamp && sizeMeasuredAt !== undefined ? { sizeMeasuredAt } : {}),
    tier,
  };
}

export async function readRegisteredWorkspaceClutter(
  baseRepo: string,
  registry: readonly { sessionId: string; path: string; baseRepo: string; ephemeral?: boolean }[],
  refs: readonly { id: string; status?: string | null; projectDir?: string | null; worktreePath?: string | null }[],
): Promise<WorkspaceClutterSummary> {
  const owned = new Map(refs.map(ref => [ref.id, ref.status]));
  const root = normalizePathKey(baseRepo);
  const byPath = new Map<string, { directory: string; active: boolean }>();
  const record = (directory: string, active: boolean) => {
    const key = normalizePathKey(directory);
    const seen = byPath.get(key);
    byPath.set(key, { directory: seen?.directory ?? directory, active: seen?.active === true || active });
  };
  for (const ref of refs) {
    if (!ref.projectDir || !ref.worktreePath || normalizePathKey(ref.projectDir) !== root) continue;
    record(ref.worktreePath, ref.status !== 'archived' && ref.status !== 'deleted');
  }
  for (const entry of registry) {
    if (entry.ephemeral || !owned.has(entry.sessionId) || normalizePathKey(entry.baseRepo) !== root) continue;
    const status = owned.get(entry.sessionId);
    record(entry.path, status !== 'archived' && status !== 'deleted');
  }
  await mapBounded([...byPath], REALPATH_CONCURRENCY, async ([key, entry]) => {
    if (!entry.active && !await isExistingDirectory(entry.directory)) byPath.delete(key);
  });
  const protectedWorktreePaths = [...byPath.values()].filter(entry => entry.active).map(entry => entry.directory);
  const counts = {
    localBranchCount: 0, cindyBranchCount: 0, worktreeCount: byPath.size,
    idleWorktreeCount: byPath.size - protectedWorktreePaths.length,
    activeWorktreeCount: protectedWorktreePaths.length, failedCleanupCount: 0,
  };
  let measuredCount = 0;
  let estimatedIdleBytes = 0;
  let sizeMeasuredAt = Infinity;
  for (const { directory, active } of byPath.values()) {
    if (active) continue;
    const known = readLastWorktreeSizeEstimate(directory);
    if (!known) continue;
    measuredCount += 1;
    estimatedIdleBytes += known.bytes;
    sizeMeasuredAt = Math.min(sizeMeasuredAt, known.measuredAt);
  }
  return { ...counts, countsPartial: true,
    ...(measuredCount ? { measuredCount, estimatedIdleBytes, sizeMeasuredAt } : {}),
    protectedWorktreePaths: protectedWorktreePaths.slice(0, MAX_PROTECTED_PATHS_IN_SUMMARY),
    tier: computeWorkspaceClutterTier(counts),
  };
}
