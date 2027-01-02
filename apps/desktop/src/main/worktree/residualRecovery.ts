import nodeFs from 'node:fs/promises';
import path from 'node:path';

import {
  snapshotTreePaths,
  unmergedDiscardHeadAndIndexMatches,
  worktreeStagedContentMatches,
} from './contentSnapshot';
import { readRecycleRecord, type WorktreeRecycleRecord } from './recycleJournal';
import { physicalWorktreeKey } from './resourceLock';
import {
  assertWorktreeGitIdentity,
  formatDirectoryIdentity,
  gitMetadataUsable,
} from './resourceSafety';
import { assertSubmodulesReleasable } from './submoduleRelease';
import type { WorktreeMeta } from './types';

export interface ResidualRecoveryCheck {
  covered: boolean;
  identity: string | null;
}

export type ResidualArchiveVerifier = (
  worktreePath: string,
  archive: NonNullable<WorktreeRecycleRecord['archive']>,
) => Promise<boolean>;

let configuredArchiveVerifier: ResidualArchiveVerifier | null = null;

export function configureResidualArchiveVerifier(verifier: ResidualArchiveVerifier | null): void {
  configuredArchiveVerifier = verifier;
}

export async function readDirectoryIdentity(
  value: string,
  fsOps: typeof nodeFs = nodeFs,
): Promise<string | null> {
  try {
    const stat = await fsOps.lstat(value, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('worktree directory identity is unsafe');
    }
    return formatDirectoryIdentity(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function collectParentDirs(saved: ReadonlySet<string> | null): ReadonlySet<string> | null {
  if (!saved) return null;
  const dirs = new Set<string>();
  for (const file of saved) {
    let slash = file.indexOf('/');
    while (slash !== -1) {
      dirs.add(file.slice(0, slash));
      slash = file.indexOf('/', slash + 1);
    }
  }
  return dirs;
}

function isPathInsideRoot(rootReal: string, candidateReal: string): boolean {
  const norm = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const rel = path.relative(norm(rootReal), norm(candidateReal));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function residualFilesAllowed(
  root: string,
  sinceMs: number,
  saved: ReadonlySet<string> | null,
  discardable: readonly string[] | null,
  fsOps: typeof nodeFs,
  ignoredPaths?: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const ignored = new Set(ignoredPaths);
  const discarded = (relative: string): boolean =>
    discardable!.some((entry) =>
      entry.endsWith('/') ? `${relative}/` === entry || relative.startsWith(entry) : relative === entry,
    );
  const savedDirs = collectParentDirs(saved);
  const rootReal = await fsOps.realpath(root).catch(() => null);
  const activeDirs = new Set<string>(rootReal ? [rootReal] : []);
  const walk = async (directory: string, prefix: string, ignoredParent = false): Promise<boolean> => {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await fsOps.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const relative = `${prefix}${entry.name}`;
      const entryPath = path.join(directory, entry.name);
      if (relative === '.git') continue;
      if (entry.isDirectory()) {
        if (saved && discarded(relative)) continue;
        if (!(await walk(entryPath, `${relative}/`, ignoredParent || ignored.has(`${relative}/`)))) return false;
        continue;
      }
      let stat;
      try {
        stat = await fsOps.lstat(entryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (Math.max(stat.mtimeMs, stat.birthtimeMs) > sinceMs) return false;
      if (ignoredParent || ignored.has(relative)) {
        if (stat.ctimeMs > sinceMs) return false;
        continue;
      }
      if (!saved || saved.has(relative) || discarded(relative)) continue;
      if (!stat.isSymbolicLink() || !savedDirs?.has(relative) || !rootReal) return false;
      let targetStat;
      let targetReal;
      try {
        [targetStat, targetReal] = await Promise.all([
          fsOps.stat(entryPath),
          fsOps.realpath(entryPath),
        ]);
      } catch {
        return false;
      }
      if (!targetStat.isDirectory() || !isPathInsideRoot(rootReal, targetReal) || activeDirs.has(targetReal)) {
        return false;
      }
      activeDirs.add(targetReal);
      try {
        if (!(await walk(entryPath, `${relative}/`))) return false;
      } finally {
        activeDirs.delete(targetReal);
      }
    }
    return true;
  };
  return walk(root, '');
}

export async function residualFilesCovered(
  meta: WorktreeMeta,
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
  fsOps: typeof nodeFs = nodeFs,
  archiveVerifier: ResidualArchiveVerifier | null = configuredArchiveVerifier,
  signal?: AbortSignal,
): Promise<boolean> {
  if (record.archive) {
    if (!archiveVerifier) return false;
    if (!(await archiveVerifier(meta.path, record.archive))) return false;
  } else {
    const since = record.removingSince;
    if (typeof since !== 'number' || !Number.isFinite(since)) return false;
    const discardable = Array.isArray(record.removalDiscardable) ? record.removalDiscardable : null;
    const saved = discardable ? await snapshotTreePaths(meta.baseRepo, snapshot.tree) : null;
    if (!(await residualFilesAllowed(meta.path, since, saved, discardable, fsOps, record.removalIgnored, signal))) return false;
  }
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta, { allowSubmodules: true });
  await assertSubmodulesReleasable(meta.path, record.discardSubmodules);
  return worktreeStagedContentMatches(meta.path, snapshot);
}

export async function residualFilesCoveredForUnmergedDiscard(
  meta: WorktreeMeta,
  record: WorktreeRecycleRecord,
  baseline: NonNullable<WorktreeRecycleRecord['discardUnmerged']>,
  fsOps: typeof nodeFs = nodeFs,
  signal?: AbortSignal,
): Promise<boolean> {
  const since = record.removingSince;
  if (typeof since !== 'number' || !Number.isFinite(since)) return false;
  const discardable = Array.isArray(record.removalDiscardable) ? record.removalDiscardable : null;
  const saved = discardable ? await snapshotTreePaths(meta.baseRepo, baseline.tree) : null;
  if (!(await residualFilesAllowed(meta.path, since, saved, discardable, fsOps, record.removalIgnored, signal))) return false;
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta, { allowSubmodules: true });
  await assertSubmodulesReleasable(meta.path, record.discardSubmodules);
  return unmergedDiscardHeadAndIndexMatches(meta.path, baseline);
}

export async function verifyFailedRecycleResidual(
  worktreePath: string,
  physicalRepo: string,
  preloadedRecord?: WorktreeRecycleRecord | null,
  fsOps: typeof nodeFs = nodeFs,
  signal?: AbortSignal,
): Promise<ResidualRecoveryCheck> {
  signal?.throwIfAborted();
  const identity = await readDirectoryIdentity(worktreePath, fsOps).catch(() => null);
  if (!identity) return { covered: false, identity: null };
  try {
    const record = preloadedRecord !== undefined
      ? preloadedRecord
      : await readRecycleRecord(worktreePath).catch(() => null);
    if (
      !record ||
      record.phase !== 'removing' ||
      record.meta.ephemeral ||
      record.retryPolicy?.state === 'kept' ||
      (record.attempts <= 0 && !record.reason)
    ) {
      return { covered: false, identity };
    }
    const [expectedKey, actualKey, expectedRepoKey, actualRepoKey] = await Promise.all([
      physicalWorktreeKey(record.meta.path),
      physicalWorktreeKey(worktreePath),
      physicalWorktreeKey(record.meta.baseRepo),
      physicalWorktreeKey(physicalRepo),
    ]);
    if (expectedKey !== actualKey || expectedRepoKey !== actualRepoKey) {
      return { covered: false, identity };
    }
    signal?.throwIfAborted();
    const metaForCheck: WorktreeMeta = {
      ...record.meta,
      path: worktreePath,
      baseRepo: physicalRepo,
    };
    const discardingUnmerged = Boolean(record.discardRecovery && record.discardUnmerged);
    if (discardingUnmerged) {
      const covered = await residualFilesCoveredForUnmergedDiscard(
        metaForCheck,
        record,
        record.discardUnmerged!,
        fsOps,
        signal,
      );
      return { covered, identity };
    }
    if (!record.snapshot) return { covered: false, identity };
    const covered = await residualFilesCovered(metaForCheck, record, record.snapshot, fsOps, configuredArchiveVerifier, signal);
    return { covered, identity };
  } catch {
    return { covered: false, identity };
  }
}
