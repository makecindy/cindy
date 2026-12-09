import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import type fsPromises from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
  captureWorktreeContent,
  hasActiveGitOperation,
  releaseSnapshotRef,
  SNAPSHOT_REF_PREFIX,
  worktreeContentMatches,
  worktreeStagedContentMatches,
  WorktreeUnmergedIndexError,
} from './contentSnapshot';
import { readUnmergedIndexEntries, WorktreeGitStateLockedError } from './conflictSnapshot';
import { gitExec, GitExecError, withWorktreeGitAdmission } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { runWithLowPriorityGit } from './gitPriority';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import { buildMultiboxGitEnv, buildMultiboxRemoveArgs, probeMultiboxVersion, shouldUseMultibox } from './multibox';
import {
  newRecycleRecord,
  readRecycleRecord,
  writeRecycleRecord,
  worktreeGeneration,
  type WorktreeRecycleRecord,
} from './recycleJournal';
import { hasRecordedRecovery } from './recycleRecordCore';
import { recyclePolicy } from './recyclePolicy';
import { withWorktreeRecycleSlot } from './recycleQueue';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import {
  assertManagedResourcePath,
  assertWorktreeGitIdentity,
  formatDirectoryIdentity,
  gitMetadataUsable,
  isSameDirectoryIdentity,
  isUnprovableLegacyDirectoryIdentity,
  WorktreeSubmoduleError,
} from './resourceSafety';
import { parseManagedWorktreePath } from './restorePlanCore';
import { isManagedWorktreePath } from './safety';
import type { WorktreeMeta } from './types';
import { hasActiveBackgroundCheckout } from './WorktreeManager';
import * as store from './worktreeStore';

export type HibernateFsOps = Pick<
  typeof fsPromises,
  'lstat' | 'readdir' | 'readlink' | 'open' | 'rm'
>;

export type HibernateFailureCode =
  | 'INVALID_WORKTREE'
  | 'WORKTREE_NOT_MANAGED'
  | 'WORKTREE_KEPT'
  | 'WORKTREE_REFERENCED'
  | 'WORKTREE_BUSY'
  | 'WORKTREE_DIRTY'
  | 'WORKTREE_UNSUPPORTED_STATE'
  | 'OWNER_CHANGED'
  | 'HIBERNATE_FAILED';

export interface HibernateFailureResult {
  ok: false;
  code: HibernateFailureCode;
  reason: string;
  message: string;
}

export interface HibernateSuccessResult {
  ok: true;
  worktreePath: string;
  baseRepo: string;
  branch: string;
  sourceBranch?: string;
  snapshotHead: string;
  dirtyArchived: boolean;
  alreadyHibernated: boolean;
  restorable: true;
}

export type HibernateWorktreeResult = HibernateSuccessResult | HibernateFailureResult;

export type LosslessCoverageCheckResult =
  | { ok: true }
  | { ok: false; code: HibernateFailureCode; reason: string; message: string };

export interface HibernateWorktreePorts {
  fsOps: HibernateFsOps;
  ownerId: string;
  assertAdmission: () => void;
  withRuntimeGuard: <T>(task: (guardHeld: () => boolean) => Promise<T>) => Promise<T>;
  withScheduleFence: <T>(task: () => Promise<T>) => Promise<T>;
  canHibernate: () => Promise<{ ok: true } | { ok: false; code: HibernateFailureCode; reason: string; message: string }>;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  onRemoved?: () => Promise<void>;
  platform?: NodeJS.Platform;
}

export interface HibernateWorktreeOptions {
  requireClean?: boolean;
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  relPath: string;
}

interface DiskEntry {
  relPath: string;
  fullPath: string;
  stat: fsSync.Stats;
}

interface GitPathAttributes {
  filter?: string;
  ident?: string;
  workingTreeEncoding?: string;
  eol?: string;
  text?: string;
  crlf?: string;
}

const STREAM_CHUNK_BYTES = 64 * 1024;
const ALLOWED_WORKTREE_GITDIR_ENTRIES_LOWER = new Set([
  'commondir',
  'gitdir',
  'head',
  'index',
  'logs',
  'refs',
  'info',
  'commit_editmsg',
  'fetch_head',
  'orig_head',
  'auto_merge',
  'merge_rr',
  'multibox.json',
  'fsmonitor--daemon',
]);

function normalizePathForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

function resolvePhysicalWithAncestorsSync(candidate: string): string | null {
  const resolved = path.resolve(candidate);
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = fsSync.realpathSync.native(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      if (code === 'EACCES' || code === 'EPERM') return null;
      return resolved;
    }
  }
}

function isEqualOrSubpath(candidateNorm: string, rootNorm: string): boolean {
  if (candidateNorm === rootNorm) return true;
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return candidateNorm.startsWith(prefix);
}

export function isPathWithinWorktreeSync(
  candidateDir: string,
  worktreePath: string,
  physicalWorktreePath?: string,
): boolean {
  if (!candidateDir) return false;
  const candidateLogical = normalizePathForCompare(candidateDir);
  const rootLogical = normalizePathForCompare(worktreePath);
  if (isEqualOrSubpath(candidateLogical, rootLogical)) return true;
  const rootPhysical = physicalWorktreePath
    ? normalizePathForCompare(physicalWorktreePath)
    : (() => {
        const resolved = resolvePhysicalWithAncestorsSync(worktreePath);
        return resolved ? normalizePathForCompare(resolved) : rootLogical;
      })();
  if (isEqualOrSubpath(candidateLogical, rootPhysical)) return true;
  const candidatePhysical = resolvePhysicalWithAncestorsSync(candidateDir);
  if (candidatePhysical === null) return true;
  const candidatePhysicalNorm = normalizePathForCompare(candidatePhysical);
  return isEqualOrSubpath(candidatePhysicalNorm, rootLogical)
    || isEqualOrSubpath(candidatePhysicalNorm, rootPhysical);
}

function fail(code: HibernateFailureCode, reason: string, message: string): HibernateFailureResult {
  return { ok: false, code, reason, message };
}

async function readGitConfigValue(worktreePath: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['config', '--get', key], worktreePath);
    return stdout.trim();
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return null;
    throw error;
  }
}

export async function assertNoUncapturedWorktreeGitState(
  worktreePath: string,
  fsOps: HibernateFsOps,
): Promise<HibernateFailureResult | null> {
  let stdout: string;
  try {
    const res = await gitExec(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], worktreePath);
    stdout = res.stdout;
  } catch (error) {
    return fail(
      'WORKTREE_UNSUPPORTED_STATE',
      'uncaptured-git-state',
      error instanceof Error ? error.message : 'Unable to resolve worktree gitdir.',
    );
  }
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 2) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', 'Unable to resolve linked worktree gitdir.');
  }
  const [gitDir, gitCommonDir] = lines;
  if (!path.isAbsolute(gitDir) || !path.isAbsolute(gitCommonDir)
    || normalizePathForCompare(gitDir) === normalizePathForCompare(gitCommonDir)) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', 'Worktree does not have an isolated linked gitdir.');
  }

  let gitDirStat: fsSync.Stats;
  try {
    gitDirStat = await fsOps.lstat(gitDir);
  } catch (error) {
    return fail(
      'WORKTREE_UNSUPPORTED_STATE',
      'uncaptured-git-state',
      error instanceof Error ? error.message : 'Unable to inspect worktree gitdir.',
    );
  }
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', 'Worktree gitdir is not a real directory.');
  }

  const topEntries = await fsOps.readdir(gitDir, { withFileTypes: true });
  for (const entry of topEntries) {
    const lower = entry.name.toLowerCase();
    if (!ALLOWED_WORKTREE_GITDIR_ENTRIES_LOWER.has(lower)) {
      return fail(
        'WORKTREE_UNSUPPORTED_STATE',
        'uncaptured-git-state',
        `Worktree gitdir contains uncaptured per-worktree state ("${entry.name}") that hibernation would destroy.`,
      );
    }
    if (lower === 'merge_rr') {
      const rrStat = await fsOps.lstat(path.join(gitDir, entry.name));
      if (!rrStat.isFile() || rrStat.isSymbolicLink() || rrStat.size !== 0) {
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'uncaptured-git-state',
          'Worktree gitdir contains non-empty MERGE_RR state that hibernation would destroy.',
        );
      }
    }
  }

  for (const subdirName of ['refs', 'info'] as const) {
    const subdirPath = path.join(gitDir, subdirName);
    let subdirStat: fsSync.Stats | null = null;
    try {
      subdirStat = await fsOps.lstat(subdirPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', `Unable to inspect worktree private ${subdirName}.`);
      }
    }
    if (!subdirStat) continue;
    if (!subdirStat.isDirectory() || subdirStat.isSymbolicLink()) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', `Worktree private ${subdirName} entry is not a directory.`);
    }
    const scanPrivateSubdir = async (dir: string, relPrefix: string): Promise<HibernateFailureResult | null> => {
      const entries = await fsOps.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const stat = await fsOps.lstat(full);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const nested = await scanPrivateSubdir(full, rel);
          if (nested) return nested;
          continue;
        }
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'uncaptured-git-state',
          `Worktree gitdir contains private state "${subdirName}/${rel}" that hibernation would destroy.`,
        );
      }
      return null;
    };
    const subdirFailure = await scanPrivateSubdir(subdirPath, '');
    if (subdirFailure) return subdirFailure;
  }

  return null;
}

async function readTreeEntries(baseRepo: string, tree: string): Promise<Map<string, TreeEntry> | HibernateFailureResult> {
  const { stdout } = await gitExec(['ls-tree', '-r', '-z', tree], baseRepo, { maxBuffer: GIT_LISTING_MAX_BUFFER });
  const entries = new Map<string, TreeEntry>();
  let scanned = 0;
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    if (++scanned % 4_096 === 0) await setImmediate();
    const tab = record.indexOf('\t');
    if (tab <= 0) {
      return fail('HIBERNATE_FAILED', 'invalid-snapshot-tree', 'Snapshot tree output could not be parsed.');
    }
    const header = record.slice(0, tab).split(' ');
    const relPath = record.slice(tab + 1);
    if (header.length !== 3 || !relPath) {
      return fail('HIBERNATE_FAILED', 'invalid-snapshot-tree', 'Snapshot tree entry is malformed.');
    }
    const [mode, type, oid] = header;
    if (mode === '160000' || type === 'commit') {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'submodule-unsupported', `Submodule entry "${relPath}" is not supported for hibernation.`);
    }
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755' && mode !== '120000')) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-entry', `Unsupported git tree entry "${relPath}" (${mode} ${type}).`);
    }
    entries.set(relPath, { mode, type, oid, relPath });
  }
  return entries;
}

async function walkWorktreeDisk(
  root: string,
  fsOps: HibernateFsOps,
): Promise<{ ok: true; files: Map<string, DiskEntry> } | HibernateFailureResult> {
  const files = new Map<string, DiskEntry>();
  let scanned = 0;

  const visit = async (dir: string, prefix: string): Promise<HibernateFailureResult | null> => {
    const names = await fsOps.readdir(dir);
    let visibleCount = 0;
    for (const name of names) {
      if (++scanned % 2_048 === 0) await setImmediate();
      if (prefix === '' && name === '.git') continue;
      visibleCount += 1;
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (name === '.git') {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'nested-repository', `Nested Git repository "${relPath}" cannot be losslessly archived.`);
      }
      const fullPath = path.join(dir, name);
      const stat = await fsOps.lstat(fullPath);
      if (stat.isSymbolicLink() || stat.isFile()) {
        files.set(relPath, { relPath, fullPath, stat });
        continue;
      }
      if (stat.isDirectory()) {
        const nestedFailure = await visit(fullPath, relPath);
        if (nestedFailure) return nestedFailure;
        continue;
      }
      return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-entry', `Special filesystem entry "${relPath}" cannot be losslessly archived.`);
    }
    if (prefix !== '' && visibleCount === 0) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'empty-directory', `Empty directory "${prefix}" is not represented in Git trees and cannot be losslessly preserved.`);
    }
    const afterNames = await fsOps.readdir(dir);
    if (afterNames.length !== names.length) {
      return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Worktree directory changed while scanning files.');
    }
    const nameSet = new Set(names);
    for (const afterName of afterNames) {
      if (!nameSet.has(afterName)) {
        return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Worktree directory changed while scanning files.');
      }
    }
    return null;
  };

  const failure = await visit(root, '');
  if (failure) return failure;
  return { ok: true, files };
}

async function readGitAttributesForPaths(
  worktreePath: string,
  paths: readonly string[],
): Promise<Map<string, GitPathAttributes>> {
  const map = new Map<string, GitPathAttributes>();
  if (paths.length === 0) return map;
  const BATCH_SIZE = 2_000;
  for (let offset = 0; offset < paths.length; offset += BATCH_SIZE) {
    const batch = paths.slice(offset, offset + BATCH_SIZE);
    const { stdout } = await gitExec(
      ['check-attr', '-z', '--stdin', 'filter', 'ident', 'working-tree-encoding', 'eol', 'text', 'crlf'],
      worktreePath,
      {
        input: `${batch.join('\0')}\0`,
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      },
    );
    const parts = stdout.split('\0');
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const relPath = parts[i];
      const attr = parts[i + 1];
      const value = parts[i + 2];
      if (!relPath || !attr) continue;
      let entry = map.get(relPath);
      if (!entry) {
        entry = {};
        map.set(relPath, entry);
      }
      if (attr === 'filter') entry.filter = value;
      else if (attr === 'ident') entry.ident = value;
      else if (attr === 'working-tree-encoding') entry.workingTreeEncoding = value;
      else if (attr === 'eol') entry.eol = value;
      else if (attr === 'text') entry.text = value;
      else if (attr === 'crlf') entry.crlf = value;
    }
  }
  return map;
}

async function hashFileRaw(
  filePath: string,
  expectedSize: number,
  oidAlgorithm: 'sha1' | 'sha256',
  fsOps: HibernateFsOps,
): Promise<{ blobOid: string; size: number }> {
  const blobHash = createHash(oidAlgorithm);
  blobHash.update(`blob ${expectedSize}\0`);
  const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const fh = await fsOps.open(filePath, 'r');
  let totalBytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      blobHash.update(buffer.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return {
    blobOid: blobHash.digest('hex'),
    size: totalBytes,
  };
}

async function classifyUncoveredPaths(worktreePath: string, extraPaths: readonly string[]): Promise<'ignored-files' | 'uncovered-files'> {
  if (extraPaths.length === 0) return 'uncovered-files';
  try {
    const { stdout } = await gitExec(['check-ignore', '-z', '--stdin'], worktreePath, {
      input: `${extraPaths.join('\0')}\0`,
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    });
    if (stdout.length > 0) return 'ignored-files';
  } catch (error) {
    if (!(error instanceof GitExecError && error.exitCode === 1)) {
      return 'uncovered-files';
    }
  }
  return 'uncovered-files';
}

function sameDiskEntryStat(before: fsSync.Stats, after: fsSync.Stats): boolean {
  return before.mode === after.mode
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs
    && before.ino === after.ino
    && before.dev === after.dev;
}

async function verifyDiskInventoryUnchanged(
  worktreePath: string,
  beforeFiles: Map<string, DiskEntry>,
  fsOps: HibernateFsOps,
): Promise<boolean> {
  const afterWalk = await walkWorktreeDisk(worktreePath, fsOps);
  if (!afterWalk.ok || afterWalk.files.size !== beforeFiles.size) return false;
  for (const [relPath, beforeEntry] of beforeFiles) {
    const afterEntry = afterWalk.files.get(relPath);
    if (!afterEntry || !sameDiskEntryStat(beforeEntry.stat, afterEntry.stat)) return false;
  }
  return true;
}

async function verifyLosslessWorktreeCoverageInternal(
  worktreePath: string,
  baseRepo: string,
  snapshotTree: string,
  oidLength: number,
  fsOps: HibernateFsOps,
  options?: {
    mode?: 'pre-delete' | 'restore';
    allowExtraFile?: (relPath: string) => Promise<boolean>;
    platform?: NodeJS.Platform;
  },
): Promise<{ ok: true; diskEntries: Map<string, DiskEntry> } | HibernateFailureResult> {
  const oidAlgorithm: 'sha1' | 'sha256' = oidLength === 64 ? 'sha256' : 'sha1';
  const [treeResult, diskResult] = await Promise.all([
    readTreeEntries(baseRepo, snapshotTree),
    walkWorktreeDisk(worktreePath, fsOps),
  ]);
  if (!('size' in treeResult)) return treeResult;
  if (!diskResult.ok) return diskResult;

  const treeEntries = treeResult;
  const diskEntries = diskResult.files;

  const extraPaths: string[] = [];
  for (const relPath of diskEntries.keys()) {
    if (treeEntries.has(relPath)) continue;
    if (options?.allowExtraFile && await options.allowExtraFile(relPath)) continue;
    extraPaths.push(relPath);
  }
  if (extraPaths.length > 0) {
    const reason = await classifyUncoveredPaths(worktreePath, extraPaths);
    return fail(
      'WORKTREE_UNSUPPORTED_STATE',
      reason,
      reason === 'ignored-files'
        ? `Worktree contains ignored files (e.g. "${extraPaths[0]}") that Git snapshots do not preserve; clean or relocate them before hibernating.`
        : `Worktree contains files not covered by the snapshot (e.g. "${extraPaths[0]}").`,
    );
  }

  for (const relPath of treeEntries.keys()) {
    if (!diskEntries.has(relPath)) {
      return fail(
        'WORKTREE_UNSUPPORTED_STATE',
        'uncovered-files',
        `Snapshot file "${relPath}" is missing on disk (sparse checkout or concurrent modification).`,
      );
    }
  }

  const regularPaths: string[] = [];
  for (const [relPath, treeEntry] of treeEntries) {
    const diskEntry = diskEntries.get(relPath)!;
    if (treeEntry.mode === '120000') {
      if (!diskEntry.stat.isSymbolicLink()) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'entry-type-mismatch', `Entry "${relPath}" is a symlink in snapshot but not on disk.`);
      }
      const targetBuf = await fsOps.readlink(diskEntry.fullPath, { encoding: 'buffer' });
      const actualOid = createHash(oidAlgorithm)
        .update(`blob ${targetBuf.length}\0`)
        .update(targetBuf)
        .digest('hex');
      if (actualOid !== treeEntry.oid) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'content-transform-mismatch', `Symlink "${relPath}" target does not match snapshot.`);
      }
      continue;
    }
    if (!diskEntry.stat.isFile() || diskEntry.stat.isSymbolicLink()) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'entry-type-mismatch', `Entry "${relPath}" is a regular file in snapshot but not on disk.`);
    }
    if (process.platform !== 'win32') {
      const diskExec = (diskEntry.stat.mode & 0o111) !== 0;
      const treeExec = treeEntry.mode === '100755';
      if (diskExec !== treeExec) {
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'executable-mode-mismatch',
          `File "${relPath}" executable mode on disk does not match Git tree mode (${treeEntry.mode}).`,
        );
      }
    }
    regularPaths.push(relPath);
  }

  const isRestoreMode = options?.mode === 'restore';
  const [attrs, autocrlfRaw, coreEolRaw] = isRestoreMode
    ? [new Map<string, GitPathAttributes>(), null, null]
    : await Promise.all([
        readGitAttributesForPaths(worktreePath, regularPaths),
        readGitConfigValue(worktreePath, 'core.autocrlf'),
        readGitConfigValue(worktreePath, 'core.eol'),
      ]);
  const autocrlf = (autocrlfRaw ?? '').toLowerCase();
  const coreEol = (coreEolRaw ?? '').toLowerCase();
  const nativeEolIsCrlf = (options?.platform ?? process.platform) === 'win32';

  let hashed = 0;

  for (const relPath of regularPaths) {
    if (++hashed % 256 === 0) await setImmediate();
    const treeEntry = treeEntries.get(relPath)!;
    const diskEntry = diskEntries.get(relPath)!;

    if (!isRestoreMode) {
      const attr = attrs.get(relPath);
      if (attr?.ident === 'set') {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-transform', `File "${relPath}" uses Git ident expansion, which cannot be guaranteed lossless.`);
      }
      if (attr?.workingTreeEncoding && attr.workingTreeEncoding !== 'unspecified' && attr.workingTreeEncoding !== 'unset') {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-transform', `File "${relPath}" uses working-tree-encoding="${attr.workingTreeEncoding}".`);
      }
      const filter = attr?.filter && attr.filter !== 'unspecified' && attr.filter !== 'unset' ? attr.filter : null;
      if (filter === 'lfs') {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'lfs-unsupported', `File "${relPath}" uses Git LFS, which is not supported for hibernation.`);
      }
      if (filter) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-transform', `File "${relPath}" uses custom Git filter "${filter}".`);
      }
      const eol = attr?.eol && attr.eol !== 'unspecified' && attr.eol !== 'unset' ? attr.eol.toLowerCase() : null;
      const textSpecified = Boolean(attr?.text && attr.text !== 'unspecified');
      const legacyCrlf = !textSpecified ? attr?.crlf : undefined;
      const textDisabled = attr?.text === 'unset' || legacyCrlf === 'unset';
      const textEnabled = Boolean(
        (attr?.text && attr.text !== 'unspecified' && attr.text !== 'unset')
        || legacyCrlf === 'set',
      );
      const legacyCrlfInput = legacyCrlf === 'input';
      const convertsToCrlfOnCheckout =
        eol === 'crlf'
        || (!legacyCrlfInput && eol !== 'lf' && (
          autocrlf === 'true'
          || coreEol === 'crlf'
          || (textEnabled && nativeEolIsCrlf && coreEol !== 'lf')
        ));
      if (!textDisabled && convertsToCrlfOnCheckout) {
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'unsupported-eol-transform',
          `File "${relPath}" is subject to checkout-time CRLF line-ending conversion.`,
        );
      }
    }

    const digest = await hashFileRaw(diskEntry.fullPath, diskEntry.stat.size, oidAlgorithm, fsOps);
    if (digest.size !== diskEntry.stat.size) {
      return fail('HIBERNATE_FAILED', 'file-changed-during-verify', `File "${relPath}" changed while verifying lossless snapshot coverage.`);
    }
    if (digest.blobOid !== treeEntry.oid) {
      return fail(
        isRestoreMode ? 'HIBERNATE_FAILED' : 'WORKTREE_UNSUPPORTED_STATE',
        isRestoreMode ? 'restore-content-mismatch' : 'content-transform-mismatch',
        isRestoreMode
          ? `Restored file "${relPath}" raw bytes do not match snapshot.`
          : `File "${relPath}" raw bytes differ from Git snapshot blob (clean/normalization transform detected).`,
      );
    }
  }

  if (!(await verifyDiskInventoryUnchanged(worktreePath, diskEntries, fsOps))) {
    return fail(
      'WORKTREE_BUSY',
      'worktree-changed-during-verify',
      'Worktree files changed while verifying lossless snapshot coverage.',
    );
  }

  return { ok: true, diskEntries };
}

export async function verifyLosslessWorktreeCoverage(
  worktreePath: string,
  baseRepo: string,
  snapshotTree: string,
  oidLength: number,
  fsOps: HibernateFsOps,
  options?: {
    mode?: 'pre-delete' | 'restore';
    allowExtraFile?: (relPath: string) => Promise<boolean>;
    platform?: NodeJS.Platform;
  },
): Promise<LosslessCoverageCheckResult> {
  const result = await verifyLosslessWorktreeCoverageInternal(
    worktreePath,
    baseRepo,
    snapshotTree,
    oidLength,
    fsOps,
    options,
  );
  return result.ok ? { ok: true } : result;
}

async function directoryIdentity(value: string, fsOps: HibernateFsOps): Promise<string | null> {
  try {
    const stat = await fsOps.lstat(value, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('worktree directory identity is unsafe');
    return formatDirectoryIdentity(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function hasKeepSentinel(worktreePath: string, fsOps: HibernateFsOps): Promise<boolean> {
  try {
    await fsOps.lstat(path.join(worktreePath, '.worktree-keep'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function hasOtherGeneration(meta: WorktreeMeta): Promise<boolean> {
  const physicalPath = await physicalWorktreeKey(meta.path);
  for (const entry of store.getAll()) {
    if (worktreeGeneration(entry) !== worktreeGeneration(meta)
      && await physicalWorktreeKey(entry.path) === physicalPath) return true;
  }
  return false;
}

async function isSnapshotClean(
  baseRepo: string,
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  if (snapshot.untracked !== true || record.archive || snapshot.conflictTree) return false;
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${snapshot.head}^{tree}`], baseRepo);
    const headTree = stdout.trim();
    return Boolean(headTree) && snapshot.tree === headTree && snapshot.indexTree === headTree;
  } catch {
    return false;
  }
}

export async function residualFilesCovered(
  meta: WorktreeMeta,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
  fsOps: HibernateFsOps,
): Promise<boolean> {
  const oidAlgorithm: 'sha1' | 'sha256' = snapshot.head.length === 64 ? 'sha256' : 'sha1';
  try {
    const stat = await fsOps.lstat(meta.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }

  const [treeResult, diskResult] = await Promise.all([
    readTreeEntries(meta.baseRepo, snapshot.tree),
    walkWorktreeDisk(meta.path, fsOps),
  ]);
  if (!('size' in treeResult)) return false;
  if (!diskResult.ok) return false;

  const treeEntries = treeResult;
  let checked = 0;
  for (const [relPath, diskEntry] of diskResult.files) {
    if (++checked % 256 === 0) await setImmediate();
    const treeEntry = treeEntries.get(relPath);
    if (!treeEntry) return false;
    if (treeEntry.mode === '120000') {
      if (!diskEntry.stat.isSymbolicLink()) return false;
      const targetBuf = await fsOps.readlink(diskEntry.fullPath, { encoding: 'buffer' });
      const actualOid = createHash(oidAlgorithm)
        .update(`blob ${targetBuf.length}\0`)
        .update(targetBuf)
        .digest('hex');
      if (actualOid !== treeEntry.oid) return false;
      continue;
    }
    if (!diskEntry.stat.isFile() || diskEntry.stat.isSymbolicLink()) return false;
    if (process.platform !== 'win32') {
      const diskExec = (diskEntry.stat.mode & 0o111) !== 0;
      if (diskExec !== (treeEntry.mode === '100755')) return false;
    }
    const digest = await hashFileRaw(diskEntry.fullPath, diskEntry.stat.size, oidAlgorithm, fsOps);
    if (digest.size !== diskEntry.stat.size || digest.blobOid !== treeEntry.oid) return false;
  }

  if (await gitMetadataUsable(meta.path)) {
    await assertWorktreeGitIdentity(meta);
    if (!(await worktreeStagedContentMatches(meta.path, snapshot))) return false;
  }
  return verifyDiskInventoryUnchanged(meta.path, diskResult.files, fsOps);
}

async function finishHibernationRemoval(
  record: WorktreeRecycleRecord,
  clean: boolean,
): Promise<void> {
  const snapshot = record.snapshot;
  if (snapshot && clean && snapshot.commit !== snapshot.head && snapshot.ref.startsWith(SNAPSHOT_REF_PREFIX)) {
    const headRef = `${snapshot.ref}-head`;
    try {
      await gitExec(['update-ref', headRef, snapshot.head, '0'.repeat(snapshot.head.length)], record.meta.baseRepo);
    } catch (error) {
      const existing = await gitExec(['rev-parse', '--verify', headRef], record.meta.baseRepo).catch(() => null);
      if (existing?.stdout.trim() !== snapshot.head) throw error;
    }
    record.discardedSnapshot = { ref: snapshot.ref, commit: snapshot.commit };
    record.snapshot = { ...snapshot, commit: snapshot.head, ref: headRef };
  }
  delete record.discardRecovery;
  delete record.discardUnmerged;
  record.phase = 'removed';
  record.reason = undefined;
  await writeRecycleRecord(record);
  if (record.discardedSnapshot) await releaseSnapshotRef(record.meta.baseRepo, record.discardedSnapshot);
}

async function checkBasicMetaGuards(
  meta: WorktreeMeta,
  ownerId: string,
  fsOps: HibernateFsOps,
): Promise<HibernateFailureResult | null> {
  if (meta.ownerStamp && meta.ownerStamp.dataOwnerId !== ownerId) {
    return fail('OWNER_CHANGED', 'owner-mismatch', 'Worktree belongs to a different account.');
  }
  if (meta.ephemeral) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'ephemeral-worktree', 'Ephemeral worktrees cannot be hibernated.');
  }
  if (meta.pendingSessionTransfer) {
    return fail('WORKTREE_BUSY', 'pending-session-transfer', 'Worktree is undergoing a session transfer.');
  }
  if (meta.quarantinePath) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'legacy-quarantine-needs-review', 'Quarantined worktree requires manual review.');
  }
  if (meta.backgroundCheckoutPending || hasActiveBackgroundCheckout(meta.sessionId)) {
    return fail('WORKTREE_BUSY', 'background-checkout-pending', 'Worktree background checkout is still in progress.');
  }
  if (await hasOtherGeneration(meta)) {
    return fail('WORKTREE_BUSY', 'other-generation-present', 'Another worktree generation is registered for this path.');
  }
  if (!isManagedWorktreePath(meta.path, meta.baseRepo, store.getAllPaths())) {
    return fail('WORKTREE_NOT_MANAGED', 'unmanaged-path', 'Path is not a Cindy-managed worktree.');
  }
  const realParent = await physicalWorktreeKey(path.dirname(meta.path));
  const expectedParent = path.join(await physicalWorktreeKey(meta.baseRepo), path.basename(path.dirname(meta.path)));
  if (realParent !== expectedParent) {
    return fail('WORKTREE_NOT_MANAGED', 'redirected-worktree-parent', 'Worktree parent directory has been redirected.');
  }
  if (await hasKeepSentinel(meta.path, fsOps)) {
    return fail('WORKTREE_KEPT', 'keep-sentinel', 'Worktree is explicitly pinned by .worktree-keep.');
  }
  return null;
}

export async function findAlreadyHibernatedWorktree(
  sessionId: string,
  worktreePath: string | null | undefined,
  ownerId: string,
  fsOps: HibernateFsOps,
): Promise<HibernateSuccessResult | null> {
  if (!worktreePath || !path.isAbsolute(worktreePath)) return null;
  if (!parseManagedWorktreePath(path.resolve(worktreePath))) return null;
  try {
    await fsOps.lstat(worktreePath);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  const record = await readRecycleRecord(worktreePath, sessionId).catch(() => null);
  if (!record || record.phase !== 'removed' || !hasRecordedRecovery(record)) return null;
  if (record.meta.sessionId !== sessionId) return null;
  if (record.meta.ownerStamp && record.meta.ownerStamp.dataOwnerId !== ownerId) return null;
  const snapshot = record.snapshot!;
  const clean = await isSnapshotClean(record.meta.baseRepo, record, snapshot);
  return {
    ok: true,
    worktreePath: record.meta.path,
    baseRepo: record.meta.baseRepo,
    branch: record.meta.branch,
    ...(record.meta.sourceBranch ? { sourceBranch: record.meta.sourceBranch } : {}),
    snapshotHead: snapshot.head,
    dirtyArchived: !clean,
    alreadyHibernated: true,
    restorable: true,
  };
}

export async function preflightHibernateManagedWorktree(
  meta: WorktreeMeta,
  ownerId: string,
  fsOps: HibernateFsOps,
  options?: HibernateWorktreeOptions,
): Promise<{ ok: true } | HibernateFailureResult> {
  const basicFailure = await checkBasicMetaGuards(meta, ownerId, fsOps);
  if (basicFailure) return basicFailure;
  const previous = await readRecycleRecord(meta.path).catch(() => null);
  if (previous?.generation === worktreeGeneration(meta)) {
    if (previous.phase === 'removing' || previous.phase === 'restoring') {
      return fail('WORKTREE_BUSY', 'transition-in-progress', `Worktree is already ${previous.phase}.`);
    }
    if (recyclePolicy(previous).state === 'kept') {
      return fail('WORKTREE_KEPT', 'user-kept', 'Worktree is explicitly marked keep.');
    }
  }
  const identity = await directoryIdentity(meta.path, fsOps);
  if (identity === null) return { ok: true };
  try {
    await assertManagedResourcePath(meta, store.getAllPaths());
    await assertWorktreeGitIdentity(meta);
  } catch (error) {
    if (error instanceof WorktreeSubmoduleError) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'submodule-unsupported', error.message);
    }
    return fail('WORKTREE_NOT_MANAGED', 'managed-identity-check-failed', error instanceof Error ? error.message : String(error));
  }
  if (await hasActiveGitOperation(meta.path)) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'active-git-operation', 'Worktree has an active Git operation (merge, rebase, cherry-pick, or revert).');
  }
  const uncapturedPreflight = await assertNoUncapturedWorktreeGitState(meta.path, fsOps);
  if (uncapturedPreflight) return uncapturedPreflight;
  const unmerged = await readUnmergedIndexEntries(meta.path, { GIT_OPTIONAL_LOCKS: '0' });
  if (unmerged.length > 0) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'unmerged-index', 'Worktree has unresolved merge conflicts.');
  }
  const diskWalk = await walkWorktreeDisk(meta.path, fsOps);
  if (!diskWalk.ok) return diskWalk;
  if (options?.requireClean) {
    const { stdout } = await gitExec(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'],
      meta.path,
      { maxBuffer: GIT_LISTING_MAX_BUFFER },
    );
    if (stdout.length > 0) {
      const entries = stdout.split('\0').filter(Boolean);
      const hasOnlyIgnored = entries.length > 0 && entries.every((line) => line.startsWith('!! '));
      return hasOnlyIgnored
        ? fail('WORKTREE_UNSUPPORTED_STATE', 'ignored-files', 'Worktree contains ignored files that Git snapshots do not preserve.')
        : fail('WORKTREE_DIRTY', 'dirty-worktree', 'Worktree has uncommitted changes and require_clean is enabled.');
    }
  }
  return { ok: true };
}

export async function hibernateManagedWorktreeWith(
  meta: WorktreeMeta,
  ports: HibernateWorktreePorts,
  options?: HibernateWorktreeOptions,
): Promise<HibernateWorktreeResult> {
  const { fsOps, ownerId, assertAdmission } = ports;
  return withWorktreeRecycleSlot(() =>
    runWithLowPriorityGit(() =>
      withWorktreeResourceLock(meta.path, () =>
        ports.withRuntimeGuard((guardHeld) => {
          const assertBoundary = () => {
            if (!guardHeld()) throw new Error('Worktree runtime guard lost');
            assertAdmission();
          };
          return withWorktreeGitAdmission(assertBoundary, () =>
            ports.withScheduleFence(async (): Promise<HibernateWorktreeResult> => {
            const checkAdmitted = async (): Promise<HibernateFailureResult | null> => {
              if (!guardHeld()) {
                return fail('WORKTREE_BUSY', 'runtime-guard-lost', 'Worktree runtime guard was lost.');
              }
              try {
                assertAdmission();
              } catch (error) {
                return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
              }
              const current = store.get(meta.sessionId);
              if (!current || worktreeGeneration(current) !== worktreeGeneration(meta)) {
                return fail('WORKTREE_BUSY', 'generation-changed', 'Worktree registration changed during hibernation.');
              }
              const can = await ports.canHibernate();
              if (!can.ok) return can;
              const refs = await loadLiveSessionPathKeys({
                contextPath: meta.path,
                excludeSessionId: meta.sessionId,
                isSessionRuntimeAlive: ports.isSessionRuntimeAlive,
              });
              const physicalPath = await physicalWorktreeKey(meta.path);
              if (hasLiveSessionReference({ ...meta, path: physicalPath }, refs)) {
                return fail(
                  'WORKTREE_REFERENCED',
                  'referenced-by-live-session',
                  'Worktree is referenced by another live session, runtime lease, or subagent.',
                );
              }
              if (!guardHeld()) {
                return fail('WORKTREE_BUSY', 'runtime-guard-lost', 'Worktree runtime guard was lost.');
              }
              try {
                assertAdmission();
              } catch (error) {
                return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
              }
              return null;
            };

            const basicFailure = await checkBasicMetaGuards(meta, ownerId, fsOps);
            if (basicFailure) return basicFailure;

            const previous = await readRecycleRecord(meta.path).catch(() => null);
            if (previous?.generation === worktreeGeneration(meta)) {
              if (previous.phase === 'removed' && hasRecordedRecovery(previous)) {
                const existingDir = await directoryIdentity(meta.path, fsOps);
                if (existingDir === null) {
                  await store.del(meta.sessionId, { path: meta.path, generation: meta.generation }, undefined, assertBoundary);
                  const clean = await isSnapshotClean(previous.meta.baseRepo, previous, previous.snapshot!);
                  if (options?.requireClean && !clean) {
                    return fail('WORKTREE_DIRTY', 'dirty-worktree', 'Worktree was already hibernated with uncommitted changes and require_clean is enabled.');
                  }
                  return {
                    ok: true,
                    worktreePath: previous.meta.path,
                    baseRepo: previous.meta.baseRepo,
                    branch: previous.meta.branch,
                    ...(previous.meta.sourceBranch ? { sourceBranch: previous.meta.sourceBranch } : {}),
                    snapshotHead: previous.snapshot!.head,
                    dirtyArchived: !clean,
                    alreadyHibernated: true,
                    restorable: true,
                  };
                }
              }
              if (previous.phase === 'removing' || previous.phase === 'restoring') {
                return fail('WORKTREE_BUSY', 'transition-in-progress', `Worktree is already ${previous.phase}.`);
              }
              if (recyclePolicy(previous).state === 'kept') {
                return fail('WORKTREE_KEPT', 'user-kept', 'Worktree is explicitly marked keep.');
              }
            }

            const admittedBefore = await checkAdmitted();
            if (admittedBefore) return admittedBefore;

            const identity = await directoryIdentity(meta.path, fsOps);
            if (identity === null) {
              return fail('INVALID_WORKTREE', 'directory-missing', 'Worktree checkout directory is missing on disk.');
            }
            if (previous?.generation === worktreeGeneration(meta) && previous.directoryIdentity
              && !(await isSameDirectoryIdentity(previous.directoryIdentity, identity, meta.baseRepo))) {
              return fail(
                'WORKTREE_UNSUPPORTED_STATE',
                isUnprovableLegacyDirectoryIdentity(previous.directoryIdentity)
                  ? 'legacy-identity-unprovable'
                  : 'directory-replaced',
                'Worktree directory identity changed unexpectedly.',
              );
            }

            try {
              await assertManagedResourcePath(meta, store.getAllPaths());
              await assertWorktreeGitIdentity(meta);
            } catch (error) {
              if (error instanceof WorktreeSubmoduleError) {
                return fail('WORKTREE_UNSUPPORTED_STATE', 'submodule-unsupported', error.message);
              }
              try {
                assertBoundary();
              } catch (boundaryError) {
                return fail('OWNER_CHANGED', 'admission-revoked', boundaryError instanceof Error ? boundaryError.message : String(boundaryError));
              }
              return fail('WORKTREE_NOT_MANAGED', 'managed-identity-check-failed', error instanceof Error ? error.message : String(error));
            }

            if (await hasActiveGitOperation(meta.path)) {
              return fail('WORKTREE_UNSUPPORTED_STATE', 'active-git-operation', 'Worktree has an active Git operation.');
            }
            const uncapturedBefore = await assertNoUncapturedWorktreeGitState(meta.path, fsOps);
            if (uncapturedBefore) return uncapturedBefore;

            const record = await newRecycleRecord(meta);
            record.directoryIdentity = identity;

            let snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>;
            try {
              snapshot = await captureWorktreeContent(
                meta.path,
                `${SNAPSHOT_REF_PREFIX}${record.id}/${randomUUID()}`,
                { includeUntracked: true, captureConflictState: false },
              );
            } catch (error) {
              if (error instanceof WorktreeUnmergedIndexError) {
                return fail('WORKTREE_UNSUPPORTED_STATE', 'unmerged-index', 'Worktree has unresolved merge conflicts.');
              }
              if (error instanceof WorktreeGitStateLockedError) {
                return fail('WORKTREE_BUSY', 'git-index-locked', 'Worktree Git index is locked.');
              }
              try {
                assertBoundary();
              } catch (boundaryError) {
                return fail('OWNER_CHANGED', 'admission-revoked', boundaryError instanceof Error ? boundaryError.message : String(boundaryError));
              }
              return fail('HIBERNATE_FAILED', 'snapshot-capture-failed', error instanceof Error ? error.message : String(error));
            }

            const releaseCapturedSnapshot = () => releaseSnapshotRef(meta.baseRepo, snapshot).catch(() => undefined);

            const clean = await isSnapshotClean(meta.baseRepo, record, snapshot);
            if (options?.requireClean && !clean) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_DIRTY', 'dirty-worktree', 'Worktree has uncommitted changes and require_clean is enabled.');
            }

            const verifyOptions = ports.platform ? { platform: ports.platform } : undefined;
            const coverage = await verifyLosslessWorktreeCoverage(
              meta.path,
              meta.baseRepo,
              snapshot.tree,
              snapshot.head.length,
              fsOps,
              verifyOptions,
            );
            if (!coverage.ok) {
              await releaseCapturedSnapshot();
              return coverage;
            }

            const useMultiboxForRemove = meta.multibox
              ? (await probeMultiboxVersion(meta.baseRepo)).available
              : await shouldUseMultibox(meta.baseRepo, { purpose: 'remove' });
            const removeArgs = useMultiboxForRemove
              ? buildMultiboxRemoveArgs(meta.path, { force: true })
              : ['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', meta.path];

            const admittedBeforeRemove = await checkAdmitted();
            if (admittedBeforeRemove) {
              await releaseCapturedSnapshot();
              return admittedBeforeRemove;
            }
            if (await directoryIdentity(meta.path, fsOps) !== identity) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'directory-replaced', 'Worktree directory changed before removal.');
            }
            try {
              await assertManagedResourcePath(meta, store.getAllPaths());
              await assertWorktreeGitIdentity(meta);
            } catch (error) {
              await releaseCapturedSnapshot();
              try {
                assertBoundary();
              } catch (boundaryError) {
                return fail('OWNER_CHANGED', 'admission-revoked', boundaryError instanceof Error ? boundaryError.message : String(boundaryError));
              }
              return fail('WORKTREE_NOT_MANAGED', 'managed-identity-check-failed', error instanceof Error ? error.message : String(error));
            }
            if (await hasActiveGitOperation(meta.path)) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_UNSUPPORTED_STATE', 'active-git-operation', 'Worktree has an active Git operation.');
            }
            const uncapturedBeforeRemove = await assertNoUncapturedWorktreeGitState(meta.path, fsOps);
            if (uncapturedBeforeRemove) {
              await releaseCapturedSnapshot();
              return uncapturedBeforeRemove;
            }
            if (!(await worktreeContentMatches(meta.path, snapshot))) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'worktree-changed-before-removal', 'Worktree content changed while preparing hibernation.');
            }
            const recheckCoverage = await verifyLosslessWorktreeCoverageInternal(
              meta.path,
              meta.baseRepo,
              snapshot.tree,
              snapshot.head.length,
              fsOps,
              verifyOptions,
            );
            if (!recheckCoverage.ok) {
              await releaseCapturedSnapshot();
              return recheckCoverage;
            }
            const uncapturedAfterRecheck = await assertNoUncapturedWorktreeGitState(meta.path, fsOps);
            if (uncapturedAfterRecheck) {
              await releaseCapturedSnapshot();
              return uncapturedAfterRecheck;
            }
            if (!(await verifyDiskInventoryUnchanged(meta.path, recheckCoverage.diskEntries, fsOps))) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Worktree files changed right before removal.');
            }
            try {
              assertBoundary();
            } catch (error) {
              await releaseCapturedSnapshot();
              return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
            }

            record.snapshot = snapshot;
            record.losslessVerify = { preserveBranch: true };
            record.removalDiscardable = [];
            record.removingSince = Date.now();
            record.phase = 'removing';
            await writeRecycleRecord(record);

            try {
              assertBoundary();
            } catch (error) {
              return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
            }
            const uncapturedRightBeforeExec = await assertNoUncapturedWorktreeGitState(meta.path, fsOps);
            if (uncapturedRightBeforeExec) return uncapturedRightBeforeExec;
            if (!(await verifyDiskInventoryUnchanged(meta.path, recheckCoverage.diskEntries, fsOps))) {
              return fail(
                'WORKTREE_BUSY',
                'worktree-changed-before-removal',
                'Worktree files changed right before removal; checkout preserved.',
              );
            }

            try {
              if (useMultiboxForRemove) {
                await gitExec(removeArgs, meta.baseRepo, {
                  extraEnv: buildMultiboxGitEnv(),
                  assertBeforeSpawn: assertBoundary,
                });
              } else {
                await gitExec(removeArgs, meta.baseRepo, { assertBeforeSpawn: assertBoundary });
              }
            } catch {
              try {
                assertBoundary();
              } catch (error) {
                return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
              }
              if (await directoryIdentity(meta.path, fsOps) !== identity) {
                return fail('HIBERNATE_FAILED', 'remove-unconfirmed', 'Worktree removal could not be confirmed; recovery journal preserved.');
              }
              const admittedBeforeFallback = await checkAdmitted();
              if (admittedBeforeFallback) return admittedBeforeFallback;
              await assertManagedResourcePath(meta, store.getAllPaths());
              if (!(await residualFilesCovered(meta, snapshot, fsOps))) {
                return fail('HIBERNATE_FAILED', 'residual-files-changed', 'Worktree residual files changed before fallback removal; recovery journal preserved.');
              }
              if (await directoryIdentity(meta.path, fsOps) !== identity) {
                return fail('HIBERNATE_FAILED', 'directory-replaced', 'Worktree directory changed before fallback removal.');
              }
              try {
                assertBoundary();
              } catch (error) {
                return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
              }
              await fsOps.rm(meta.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            }

            if (await directoryIdentity(meta.path, fsOps) !== null) {
              return fail('HIBERNATE_FAILED', 'directory-still-present', 'Worktree directory remained on disk after removal.');
            }
            await gitExec(['worktree', 'prune'], meta.baseRepo, { assertBeforeSpawn: assertBoundary });
            await finishHibernationRemoval(record, clean);
            await ports.onRemoved?.().catch(() => undefined);
            await store.del(meta.sessionId, { path: meta.path, generation: meta.generation }, undefined, assertBoundary);

            return {
              ok: true,
              worktreePath: meta.path,
              baseRepo: meta.baseRepo,
              branch: meta.branch,
              ...(meta.sourceBranch ? { sourceBranch: meta.sourceBranch } : {}),
              snapshotHead: snapshot.head,
              dirtyArchived: !clean,
              alreadyHibernated: false,
              restorable: true,
            };
          }),
          );
        }),
      ),
    ),
  );
}
