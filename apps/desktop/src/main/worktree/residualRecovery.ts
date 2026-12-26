import { createHash } from 'node:crypto';
import type * as fsSync from 'node:fs';
import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
  filesMatchSnapshotBlobs,
  snapshotTreeEntries,
  unmergedDiscardHeadAndIndexMatches,
  worktreeStagedContentMatches,
  type SnapshotTreeEntry,
} from './contentSnapshot';
import { readRecycleRecord, type WorktreeRecycleRecord } from './recycleJournal';
import { physicalWorktreeKey } from './resourceLock';
import {
  assertWorktreeGitIdentity,
  formatDirectoryIdentity,
  gitMetadataUsable,
} from './resourceSafety';
import type { WorktreeMeta } from './types';

const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_SAFE_BIGINT_SIZE = BigInt(Number.MAX_SAFE_INTEGER);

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

function collectParentDirs(saved: ReadonlyMap<string, SnapshotTreeEntry>): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const file of saved.keys()) {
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

function sameDiskStat(before: fsSync.BigIntStats, after: fsSync.BigIntStats): boolean {
  return before.mode === after.mode
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs
    && before.ino === after.ino
    && before.dev === after.dev;
}

async function hashFileBlobOid(
  filePath: string,
  expectedSize: number,
  oidAlgorithm: 'sha1' | 'sha256',
  fsOps: typeof nodeFs,
): Promise<{ blobOid: string; size: number }> {
  const hash = createHash(oidAlgorithm);
  hash.update(`blob ${expectedSize}\0`);
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fh = await fsOps.open(filePath, 'r');
  let totalBytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return { blobOid: hash.digest('hex'), size: totalBytes };
}

function isGitMetadataEntryName(name: string): boolean {
  return name === '.git'
    || ((process.platform === 'win32' || process.platform === 'darwin') && name.toLowerCase() === '.git');
}

type TreeEntryMatch = 'same' | 'different' | 'check-with-git';

async function matchTreeEntry(
  entryPath: string,
  stat: fsSync.BigIntStats,
  treeEntry: SnapshotTreeEntry,
  fsOps: typeof nodeFs,
): Promise<TreeEntryMatch> {
  const oidAlgorithm: 'sha1' | 'sha256' = treeEntry.oid.length === 64 ? 'sha256' : 'sha1';
  const linkAsFile = treeEntry.mode === '120000' && process.platform === 'win32' && stat.isFile();
  if (treeEntry.mode === '120000' && !linkAsFile) {
    if (!stat.isSymbolicLink()) return 'different';
    try {
      const targetBuf = await fsOps.readlink(entryPath, { encoding: 'buffer' });
      const actualOid = createHash(oidAlgorithm)
        .update(`blob ${targetBuf.length}\0`)
        .update(targetBuf)
        .digest('hex');
      return actualOid === treeEntry.oid ? 'same' : 'different';
    } catch {
      return 'different';
    }
  }
  if (!linkAsFile && treeEntry.mode !== '100644' && treeEntry.mode !== '100755') return 'different';
  if (!stat.isFile() || stat.isSymbolicLink()) return 'different';
  if (process.platform !== 'win32') {
    const diskExec = (stat.mode & 0o100n) !== 0n;
    if (diskExec !== (treeEntry.mode === '100755')) return 'different';
  }
  if (stat.size < 0n || stat.size > MAX_SAFE_BIGINT_SIZE) return 'different';
  try {
    const expectedSize = Number(stat.size);
    const digest = await hashFileBlobOid(entryPath, expectedSize, oidAlgorithm, fsOps);
    if (BigInt(digest.size) !== stat.size) return 'different';
    if (digest.blobOid === treeEntry.oid) return 'same';
    return linkAsFile ? 'different' : 'check-with-git';
  } catch {
    return 'different';
  }
}

async function verifyVisitedInventoryUnchanged(
  root: string,
  visitedDirs: ReadonlyMap<string, ReadonlySet<string>>,
  seenFiles: ReadonlyMap<string, fsSync.BigIntStats>,
  fsOps: typeof nodeFs,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const [directory, expectedNames] of visitedDirs) {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await fsOps.readdir(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    const currentNames = new Set<string>();
    for (const entry of entries) {
      if (entry.name === '.git' && directory === root) continue;
      currentNames.add(entry.name);
      if (!expectedNames.has(entry.name)) return false;
    }
    if (currentNames.size !== expectedNames.size) return false;
  }
  let checked = 0;
  for (const [entryPath, beforeStat] of seenFiles) {
    if (++checked % 256 === 0) await setImmediate();
    signal?.throwIfAborted();
    let afterStat: fsSync.BigIntStats;
    try {
      afterStat = await fsOps.lstat(entryPath, { bigint: true });
    } catch {
      return false;
    }
    if (!sameDiskStat(beforeStat, afterStat)) return false;
  }
  return true;
}

async function residualFilesAllowed(
  root: string,
  sinceMs: number,
  baseRepo: string,
  tree: string,
  saved: ReadonlyMap<string, SnapshotTreeEntry>,
  discardable: readonly string[] | null,
  fsOps: typeof nodeFs,
  ignoredPaths?: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const ignored = new Set(ignoredPaths);
  const discarded = (relative: string): boolean =>
    Boolean(discardable?.some((entry) =>
      entry.endsWith('/') ? `${relative}/` === entry || relative.startsWith(entry) : relative === entry,
    ));
  const savedDirs = collectParentDirs(saved);
  const rootReal = await fsOps.realpath(root).catch(() => null);
  const activeDirs = new Set<string>(rootReal ? [rootReal] : []);
  const visitedDirs = new Map<string, Set<string>>();
  const seenFiles = new Map<string, fsSync.BigIntStats>();
  const checkWithGit = new Map<string, string>();
  let checked = 0;
  const walk = async (directory: string, prefix: string, ignoredParent = false): Promise<boolean> => {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await fsOps.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && prefix === '') return true;
      return false;
    }
    const expectedNames = new Set<string>();
    visitedDirs.set(directory, expectedNames);
    for (const entry of entries) {
      signal?.throwIfAborted();
      const relative = `${prefix}${entry.name}`;
      const entryPath = path.join(directory, entry.name);
      if (relative === '.git') continue;
      if (isGitMetadataEntryName(entry.name)) return false;
      expectedNames.add(entry.name);
      let stat: fsSync.BigIntStats;
      try {
        stat = await fsOps.lstat(entryPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          expectedNames.delete(entry.name);
          continue;
        }
        return false;
      }
      if (stat.isDirectory()) {
        if (discarded(relative)) continue;
        if (!(await walk(entryPath, `${relative}/`, ignoredParent || ignored.has(`${relative}/`)))) return false;
        continue;
      }
      if (++checked % 256 === 0) await setImmediate();
      const treeEntry = saved.get(relative);
      if (treeEntry) {
        const match = await matchTreeEntry(entryPath, stat, treeEntry, fsOps);
        if (match === 'different') return false;
        if (match === 'check-with-git') checkWithGit.set(relative, treeEntry.oid);
        seenFiles.set(entryPath, stat);
        continue;
      }
      const mtimeMs = Number(stat.mtimeMs);
      const birthtimeMs = Number(stat.birthtimeMs);
      const ctimeMs = Number(stat.ctimeMs);
      if (Math.max(mtimeMs, birthtimeMs) > sinceMs) return false;
      if (ignoredParent || ignored.has(relative)) {
        if (ctimeMs > sinceMs) return false;
        seenFiles.set(entryPath, stat);
        continue;
      }
      if (discarded(relative)) {
        seenFiles.set(entryPath, stat);
        continue;
      }
      if (!stat.isSymbolicLink() || !savedDirs.has(relative) || !rootReal) return false;
      let targetStat;
      let targetReal;
      try {
        [targetStat, targetReal] = await Promise.all([
          fsOps.stat(entryPath, { bigint: true }),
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
  if (!(await walk(root, ''))) return false;
  if (checkWithGit.size > 0
    && !(await filesMatchSnapshotBlobs(baseRepo, root, tree, checkWithGit, signal).catch(() => false))) return false;
  return verifyVisitedInventoryUnchanged(root, visitedDirs, seenFiles, fsOps, signal);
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
    let saved: Map<string, SnapshotTreeEntry>;
    try {
      saved = await snapshotTreeEntries(meta.baseRepo, snapshot.tree);
    } catch {
      return false;
    }
    if (!(await residualFilesAllowed(meta.path, since, meta.baseRepo, snapshot.tree, saved, discardable, fsOps, record.removalIgnored, signal))) return false;
  }
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta);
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
  let saved: Map<string, SnapshotTreeEntry>;
  try {
    saved = await snapshotTreeEntries(meta.baseRepo, baseline.tree);
  } catch {
    return false;
  }
  if (!(await residualFilesAllowed(meta.path, since, meta.baseRepo, baseline.tree, saved, discardable, fsOps, record.removalIgnored, signal))) return false;
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta);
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
