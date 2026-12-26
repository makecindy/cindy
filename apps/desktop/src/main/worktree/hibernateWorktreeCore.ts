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
import {
  readUnmergedIndexEntries, readWorktreeHeadHistory, worktreeHeadHistoryMatches,
  WorktreeGitStateLockedError, WorktreeHeadHistoryError, WORKTREE_HEAD_HISTORY_PATHS, type WorktreeHeadHistory,
} from './conflictSnapshot';
import { gitExec, GitExecError, withWorktreeGitAdmission } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { runWithLowPriorityGit } from './gitPriority';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import { buildMultiboxGitEnv, buildMultiboxRemoveArgs, probeMultiboxVersion, shouldUseMultibox } from './multibox';
import {
  newRecycleRecord,
  readRecycleRecord,
  recycleJournalRoot,
  rollBackUnstartedRemoval,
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
import { pinLfsRecovery, releaseLfsRecovery, type LfsRecoveryFile } from './restoreRecoveryLfsCore';
import { parseManagedWorktreePath } from './restorePlanCore';
import {
  expectedConeSparseCheckoutLines,
  foldGitPathCase,
  createConeSparsePathMatcher, isPathCoveredByConeSparsePathMatcher, type ConeSparsePathMatcher,
  readSparseCheckoutIgnoreCase,
  resolveWorktreeSparseProfile,
  WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY,
  type SparseWorktreeCheckoutProfile,
} from './sparseProfiles';
import { isManagedWorktreePath } from './safety';
import type { WorktreeMeta } from './types';
import { hasActiveBackgroundCheckout } from './WorktreeManager';
import * as store from './worktreeStore';

export type HibernateFsOps = Pick<
  typeof fsPromises,
  'lstat' | 'readdir' | 'readlink' | 'open' | 'link' | 'rm'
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
  automatic?: boolean;
  lastFileActivityCutoff?: number;
  assertIdleBeforeRemove?: () => void;
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  relPath: string;
}

export interface DiskEntry {
  relPath: string;
  fullPath: string;
  stat: fsSync.BigIntStats;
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
const MAX_SAFE_BIGINT_SIZE = BigInt(Number.MAX_SAFE_INTEGER);
const ALLOWED_WORKTREE_GITDIR_ENTRIES_EXACT = new Set([
  'commondir',
  'gitdir',
  'HEAD',
  'index',
  'logs',
  'refs',
  'info',
  'COMMIT_EDITMSG',
  ...WORKTREE_HEAD_HISTORY_PATHS.filter((name) => !name.includes('/')),
  'MERGE_RR',
  'multibox.json',
  'fsmonitor--daemon',
]);
const ALLOWED_WORKTREE_GITDIR_ENTRIES_LOWER = new Set(
  [...ALLOWED_WORKTREE_GITDIR_ENTRIES_EXACT].map((name) => name.toLowerCase()),
);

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

async function canPublishHeadHistory(gitDir: string, fsOps: HibernateFsOps): Promise<boolean> {
  const probe = path.join(gitDir, '.cindy-history-probe-' + randomUUID());
  try {
    await fsOps.link(path.join(gitDir, 'HEAD'), probe);
  } catch {
    return false;
  }
  await fsOps.rm(probe, { force: true });
  return true;
}

function toSafeByteSize(size: bigint): number | null {
  if (size < 0n || size > MAX_SAFE_BIGINT_SIZE) return null;
  return Number(size);
}

const MAX_SPARSE_GITDIR_FILE_BYTES = 64 * 1024;

async function readSmallRegularFileUtf8(
  filePath: string,
  fsOps: HibernateFsOps,
  maxBytes = MAX_SPARSE_GITDIR_FILE_BYTES,
): Promise<string | null> {
  let stat: fsSync.BigIntStats;
  try {
    stat = await fsOps.lstat(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 0n || stat.size > BigInt(maxBytes)) return null;
  const handle = await fsOps.open(filePath, "r");
  try {
    const size = Number(stat.size);
    if (size === 0) return "";
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function verifySparseWorktreeConfig(
  gitDir: string,
  configPath: string,
  sparseProfile: SparseWorktreeCheckoutProfile,
  fsOps: HibernateFsOps,
): Promise<HibernateFailureResult | null> {
  const rawText = await readSmallRegularFileUtf8(configPath, fsOps);
  if (rawText === null) {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "uncaptured-git-state",
      "Worktree config.worktree is not a readable regular file within safe verification limits.",
    );
  }
  let stdout: string;
  try {
    const result = await gitExec(["--git-dir=.", "config", "--worktree", "--no-includes", "--list", "-z"], gitDir);
    stdout = result.stdout;
  } catch (error) {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "uncaptured-git-state",
      error instanceof Error ? error.message : "Unable to read active worktree configuration.",
    );
  }
  const expectedExact = new Map<string, string>([
    ["core.sparsecheckout", "true"],
    ["core.sparsecheckoutcone", "true"],
    ["lfs.fetchinclude", sparseProfile.lfsInclude.join(",")],
    ["lfs.fetchexclude", sparseProfile.lfsExclude.join(",")],
    [WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY.toLowerCase(), sparseProfile.id],
  ]);
  const seen = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const newlineIndex = record.indexOf("\n");
    if (newlineIndex <= 0) {
      return fail("WORKTREE_UNSUPPORTED_STATE", "uncaptured-git-state", "Worktree config.worktree contains an unparseable entry.");
    }
    const key = record.slice(0, newlineIndex).toLowerCase();
    const value = record.slice(newlineIndex + 1);
    if (seen.has(key)) {
      return fail("WORKTREE_UNSUPPORTED_STATE", "uncaptured-git-state", `Worktree config.worktree contains duplicate key "${key}".`);
    }
    seen.set(key, value);
    if (key === 'core.ignorecase' && sparseProfile.ignoreCase !== undefined && value === String(sparseProfile.ignoreCase)) continue;
    if (key === "index.sparse") {
      if (value !== "true" && value !== "false") {
        return fail("WORKTREE_UNSUPPORTED_STATE", "uncaptured-git-state", "Worktree config.worktree has unexpected index.sparse value.");
      }
      continue;
    }
    if (key === "advice.sparseindexexpanded") {
      if (value !== "false") {
        return fail("WORKTREE_UNSUPPORTED_STATE", "uncaptured-git-state", "Worktree config.worktree has unexpected advice.sparseIndexExpanded value.");
      }
      continue;
    }
    const expectedValue = expectedExact.get(key);
    if (expectedValue === undefined || value !== expectedValue) {
      return fail(
        "WORKTREE_UNSUPPORTED_STATE",
        "uncaptured-git-state",
        `Worktree config.worktree contains uncaptured setting ("${key}") that hibernation would destroy.`,
      );
    }
  }
  for (const [requiredKey, requiredValue] of expectedExact) {
    if (seen.get(requiredKey) !== requiredValue) {
      return fail(
        "WORKTREE_UNSUPPORTED_STATE",
        "uncaptured-git-state",
        `Worktree config.worktree does not match the declared sparse profile (missing or changed "${requiredKey}").`,
      );
    }
  }
  return null;
}

async function verifySparseCheckoutRulesFile(
  rulesPath: string,
  sparseProfile: SparseWorktreeCheckoutProfile,
  fsOps: HibernateFsOps,
  ignoreCase: boolean,
): Promise<HibernateFailureResult | null> {
  const rawText = await readSmallRegularFileUtf8(rulesPath, fsOps);
  if (rawText === null) {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "uncaptured-git-state",
      "Worktree info/sparse-checkout is not a readable regular file within safe verification limits.",
    );
  }
  const lines = rawText.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2 || lines[0] !== "/*" || lines[1] !== "!/*/") {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "uncaptured-git-state",
      "Worktree info/sparse-checkout does not use standard cone rules matching the declared sparse profile.",
    );
  }
  const expected = expectedConeSparseCheckoutLines(sparseProfile.sparsePaths, ignoreCase);
  const canonicalLines = ignoreCase ? lines.map(foldGitPathCase) : lines;
  const seen = new Set<string>();
  const valid = canonicalLines.every((line) => {
    if (!expected.has(line) || seen.has(line)) return false;
    if (line.startsWith('!/') && line !== '!/*/' && !seen.has(line.slice(1, -2))) return false;
    seen.add(line);
    return true;
  });
  if (!valid || seen.size !== expected.size) {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "uncaptured-git-state",
      "Worktree info/sparse-checkout rules differ from the declared sparse profile and would be lost on restore.",
    );
  }
  return null;
}

async function resolveExpectedSparseProfile(
  meta: Pick<WorktreeMeta, 'baseRepo' | 'path' | 'sparseProfile'>,
): Promise<{ ok: true; sparseProfile?: SparseWorktreeCheckoutProfile & { ignoreCase: boolean } } | HibernateFailureResult> {
  if (meta.sparseProfile === undefined) return { ok: true, sparseProfile: undefined };
  const resolved = await resolveWorktreeSparseProfile(meta.baseRepo, meta.sparseProfile);
  if (!resolved) {
    return fail(
      "WORKTREE_UNSUPPORTED_STATE",
      "sparse-profile-unavailable",
      `Declared sparse profile "${meta.sparseProfile}" cannot be resolved from repository config for lossless restore.`,
    );
  }
  const { id, sparsePaths, lfsInclude, lfsExclude } = resolved;
  return { ok: true, sparseProfile: { id, sparsePaths, lfsInclude, lfsExclude, ignoreCase: await readSparseCheckoutIgnoreCase(meta.path) } };
}

async function readSkipWorktreePaths(worktreePath: string): Promise<Set<string>> {
  const { stdout } = await gitExec(["ls-files", "-v", "-z"], worktreePath, {
    extraEnv: { GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  });
  const skipped = new Set<string>();
  for (const record of stdout.split("\0")) {
    if (record.length > 2 && record[0] === "S" && record[1] === " ") {
      skipped.add(record.slice(2));
    }
  }
  return skipped;
}

async function readChangedPathsAgainstBaselines(
  baseRepo: string,
  baselines: readonly string[],
  snapshotTree: string,
  diffFilter: 'ACMRT' | 'D' = 'ACMRT',
): Promise<Set<string>> {
  const changed = new Set<string>();
  for (const baseline of new Set(baselines)) {
    const { stdout } = await gitExec([
      "diff-tree", "-r", "-z", "--no-commit-id", "--name-only", "--no-renames",
      "--ignore-submodules=all", '--diff-filter=' + diffFilter, baseline, snapshotTree,
    ], baseRepo, { maxBuffer: GIT_LISTING_MAX_BUFFER });
    for (const file of stdout.split("\0")) if (file) changed.add(file);
  }
  return changed;
}

export async function assertNoUncapturedGitDirState(
  gitDir: string,
  fsOps: HibernateFsOps,
  options?: { allowMissing?: boolean; platform?: NodeJS.Platform; sparseProfile?: SparseWorktreeCheckoutProfile },
): Promise<HibernateFailureResult | null> {
  let gitDirStat: fsSync.BigIntStats;
  try {
    gitDirStat = await fsOps.lstat(gitDir, { bigint: true });
  } catch (error) {
    if (options?.allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return fail(
      'WORKTREE_UNSUPPORTED_STATE',
      'uncaptured-git-state',
      error instanceof Error ? error.message : 'Unable to inspect worktree gitdir.',
    );
  }
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) {
    return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', 'Worktree gitdir is not a real directory.');
  }

  const caseInsensitivePlatform = (options?.platform ?? process.platform) === 'win32';
  const topEntries = await fsOps.readdir(gitDir, { withFileTypes: true });
  const pendingSparseMetadata = new Set(options?.sparseProfile ? ['config.worktree', 'info/sparse-checkout'] : []);
  for (const entry of topEntries) {
    const lower = entry.name.toLowerCase();
    const isSparseConfig = Boolean(options?.sparseProfile)
      && (caseInsensitivePlatform ? lower === "config.worktree" : entry.name === "config.worktree");
    const allowed = isSparseConfig || (caseInsensitivePlatform
      ? ALLOWED_WORKTREE_GITDIR_ENTRIES_LOWER.has(lower)
      : ALLOWED_WORKTREE_GITDIR_ENTRIES_EXACT.has(entry.name));
    if (!allowed) {
      return fail(
        'WORKTREE_UNSUPPORTED_STATE',
        'uncaptured-git-state',
        `Worktree gitdir contains uncaptured per-worktree state ("${entry.name}") that hibernation would destroy.`,
      );
    }
    if (isSparseConfig && options?.sparseProfile) {
      const configFailure = await verifySparseWorktreeConfig(gitDir, path.join(gitDir, entry.name), options.sparseProfile, fsOps);
      if (configFailure) return configFailure;
      pendingSparseMetadata.delete('config.worktree');
      continue;
    }
    if (lower === 'merge_rr') {
      const rrStat = await fsOps.lstat(path.join(gitDir, entry.name), { bigint: true });
      if (!rrStat.isFile() || rrStat.isSymbolicLink() || rrStat.size !== 0n) {
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'uncaptured-git-state',
          'Worktree gitdir contains non-empty MERGE_RR state that hibernation would destroy.',
        );
      }
    }
    if (lower === 'logs') {
      const logs = path.join(gitDir, entry.name);
      const stat = await fsOps.lstat(logs, { bigint: true });
      if (!stat.isDirectory() || (await fsOps.readdir(logs)).some((name) => name !== 'HEAD')) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', 'Worktree gitdir contains uncaptured reflog state.');
      }
    }
    if (lower === 'refs' || lower === 'info') {
      const subdirPath = path.join(gitDir, entry.name);
      const subdirStat = await fsOps.lstat(subdirPath, { bigint: true });
      if (!subdirStat.isDirectory() || subdirStat.isSymbolicLink()) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', `Worktree private ${entry.name} entry is not a directory.`);
      }
      const scanPrivateSubdir = async (dir: string, relPrefix: string): Promise<HibernateFailureResult | null> => {
        const entries = await fsOps.readdir(dir, { withFileTypes: true });
        for (const child of entries) {
          const full = path.join(dir, child.name);
          const rel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
          const stat = await fsOps.lstat(full, { bigint: true });
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            const nested = await scanPrivateSubdir(full, rel);
            if (nested) return nested;
            continue;
          }
          const isSparseRulesFile = Boolean(options?.sparseProfile) && lower === "info"
            && (caseInsensitivePlatform ? rel.toLowerCase() === "sparse-checkout" : rel === "sparse-checkout");
          if (isSparseRulesFile && options?.sparseProfile) {
            const ignoreCase = await readSparseCheckoutIgnoreCase(gitDir, true);
            if (options.sparseProfile.ignoreCase !== undefined && options.sparseProfile.ignoreCase !== ignoreCase) {
              return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Git core.ignoreCase changed while verifying the sparse worktree.');
            }
            const rulesFailure = await verifySparseCheckoutRulesFile(full, options.sparseProfile, fsOps, ignoreCase);
            if (rulesFailure) return rulesFailure;
            pendingSparseMetadata.delete('info/sparse-checkout');
            continue;
          }
          return fail(
            'WORKTREE_UNSUPPORTED_STATE',
            'uncaptured-git-state',
            `Worktree gitdir contains private state "${entry.name}/${rel}" that hibernation would destroy.`,
          );
        }
        return null;
      };
      const subdirFailure = await scanPrivateSubdir(subdirPath, '');
      if (subdirFailure) return subdirFailure;
    }
  }

  if (pendingSparseMetadata.size > 0) {
    return fail(
      'WORKTREE_UNSUPPORTED_STATE',
      'uncaptured-git-state',
      'Required sparse worktree metadata was not verified: ' + [...pendingSparseMetadata].join(', ') + '.',
    );
  }
  return null;
}

export async function assertNoUncapturedWorktreeGitState(
  worktreePath: string,
  fsOps: HibernateFsOps,
  options?: { platform?: NodeJS.Platform; sparseProfile?: SparseWorktreeCheckoutProfile },
): Promise<{ ok: true; gitDir: string } | HibernateFailureResult> {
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

  const failure = await assertNoUncapturedGitDirState(gitDir, fsOps, options);
  if (failure) return failure;
  return { ok: true, gitDir };
}

async function readTreeEntries(baseRepo: string, tree: string, extraEnv?: Record<string, string>): Promise<Map<string, TreeEntry> | HibernateFailureResult> {
  const { stdout } = await gitExec(['ls-tree', '-r', '-z', tree], baseRepo, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER });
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

export const LOSSLESS_POSIX_CHECKOUT_UMASK = 0o022;
export const LOSSLESS_POSIX_DIRECTORY_MODE = 0o777 & ~LOSSLESS_POSIX_CHECKOUT_UMASK;

function directoryHasCheckoutMode(stat: fsSync.BigIntStats): boolean {
  return stat.isDirectory() && (stat.mode & 0o7777n) === BigInt(LOSSLESS_POSIX_DIRECTORY_MODE);
}

async function walkWorktreeDisk(
  root: string,
  fsOps: HibernateFsOps,
  checkPermissions = false,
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
      const stat = await fsOps.lstat(fullPath, { bigint: true });
      if (stat.isSymbolicLink() || stat.isFile()) {
        files.set(relPath, { relPath, fullPath, stat });
        continue;
      }
      if (stat.isDirectory()) {
        if (checkPermissions && !directoryHasCheckoutMode(stat)) {
          return fail('WORKTREE_UNSUPPORTED_STATE', 'directory-permissions-mismatch',
            `Directory "${relPath}" has POSIX permissions that Git checkout cannot reproduce.`);
        }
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

  if (checkPermissions) {
    const [rootStat, parentStat] = await Promise.all([
      fsOps.lstat(root, { bigint: true }),
      fsOps.lstat(path.dirname(root), { bigint: true }),
    ]);
    if (!directoryHasCheckoutMode(rootStat) || !parentStat.isDirectory() || (parentStat.mode & 0o2000n) !== 0n) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'directory-permissions-mismatch',
        'The worktree root has nonstandard POSIX permissions or would inherit setgid from its parent.');
    }
  }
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
  hashLfs = false,
): Promise<{ blobOid: string; size: number; lfsOid?: string; pointer?: boolean }> {
  const lfs = hashLfs ? createHash('sha256') : undefined;
  let pointer = '';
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
      if (lfs) {
        lfs.update(buffer.subarray(0, bytesRead));
        if (expectedSize <= 160 && totalBytes < 160) pointer += buffer.toString('latin1', 0, bytesRead);
      }
      totalBytes += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return {
    blobOid: blobHash.digest('hex'),
    ...(lfs ? {
      lfsOid: lfs.digest('hex'),
      pointer: /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[a-f0-9]{64}\nsize (?:0|[1-9]\d{0,15})\n$/.test(pointer),
    } : {}),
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

function sameDiskEntryStat(before: fsSync.BigIntStats, after: fsSync.BigIntStats): boolean {
  return before.mode === after.mode
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs
    && before.ino === after.ino
    && before.dev === after.dev;
}

export async function verifyDiskInventoryUnchanged(
  worktreePath: string,
  beforeFiles: Map<string, DiskEntry>,
  fsOps: HibernateFsOps,
  checkPermissions = false,
): Promise<boolean> {
  const afterWalk = await walkWorktreeDisk(worktreePath, fsOps, checkPermissions);
  if (!afterWalk.ok || afterWalk.files.size !== beforeFiles.size) return false;
  for (const [relPath, beforeEntry] of beforeFiles) {
    const afterEntry = afterWalk.files.get(relPath);
    if (!afterEntry || !sameDiskEntryStat(beforeEntry.stat, afterEntry.stat)) return false;
  }
  return true;
}

function matchesPosixCheckoutMode(mode: bigint, treeMode: string): boolean {
  const creationMode = treeMode === '100755' ? 0o777 : 0o666;
  return (mode & 0o7777n) === BigInt(creationMode & ~LOSSLESS_POSIX_CHECKOUT_UMASK);
}

type SparseSnapshot = Pick<NonNullable<WorktreeRecycleRecord['snapshot']>, 'head' | 'indexTree' | 'tree'>;

export async function createSparseRestoreFilter(baseRepo: string, snapshot: SparseSnapshot, matcher: ConeSparsePathMatcher) {
  const changed = await readChangedPathsAgainstBaselines(baseRepo, [snapshot.head, snapshot.indexTree], snapshot.tree);
  return (relPath: string) => changed.has(relPath) || isPathCoveredByConeSparsePathMatcher(relPath, matcher);
}

async function verifyLosslessWorktreeCoverageInternal(
  worktreePath: string,
  baseRepo: string,
  snapshotTree: string,
  oidLength: number,
  fsOps: HibernateFsOps,
  options?: {
    mode?: 'pre-delete' | 'restore';
    recoveryEnv?: Record<string, string>;
    lfsFiles?: LfsRecoveryFile[];
    allowMissing?: boolean;
    allowExtraFile?: (relPath: string) => Promise<boolean>;
    platform?: NodeJS.Platform;
    checkPermissions?: boolean;
    sparseProfile?: Pick<SparseWorktreeCheckoutProfile, 'sparsePaths' | 'ignoreCase'>;
    sparseSnapshot?: SparseSnapshot;
  },
): Promise<{ ok: true; diskEntries: Map<string, DiskEntry>; sparseOmissions: string[] } | HibernateFailureResult> {
  const oidAlgorithm: 'sha1' | 'sha256' = oidLength === 64 ? 'sha256' : 'sha1';
  const checkPermissions = process.platform !== 'win32' && options?.checkPermissions === true;
  const [treeResult, diskResult] = await Promise.all([
    readTreeEntries(baseRepo, snapshotTree, options?.recoveryEnv),
    walkWorktreeDisk(worktreePath, fsOps, checkPermissions),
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

  const sparseProfile = options?.sparseProfile;
  const isRestore = options?.mode === 'restore';
  const ignoreCase = sparseProfile ? await readSparseCheckoutIgnoreCase(worktreePath) : false;
  if (sparseProfile?.ignoreCase !== undefined && sparseProfile.ignoreCase !== ignoreCase) {
    return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Git core.ignoreCase differs from the captured sparse worktree setting.');
  }
  const skipWorktreePaths = sparseProfile && !isRestore ? await readSkipWorktreePaths(worktreePath) : null;
  const sparseMatcher = sparseProfile ? createConeSparsePathMatcher(sparseProfile.sparsePaths, ignoreCase) : null;
  const shouldRestore = sparseMatcher && options?.sparseSnapshot
    ? await createSparseRestoreFilter(baseRepo, options.sparseSnapshot, sparseMatcher)
    : undefined;
  if (sparseMatcher && !isRestore && options?.sparseSnapshot) {
    const { head, indexTree } = options.sparseSnapshot;
    for (const [baseline, target, stage] of [[head, indexTree, 'Staged'], [indexTree, snapshotTree, 'Unstaged']]) {
      const deletions = await readChangedPathsAgainstBaselines(baseRepo, [baseline], target, 'D');
      for (const relPath of deletions) {
        if (!isPathCoveredByConeSparsePathMatcher(relPath, sparseMatcher)) {
          return fail(
            'WORKTREE_UNSUPPORTED_STATE',
            'uncovered-files',
            stage + ' deletion "' + relPath + '" is outside the sparse profile and cannot be guaranteed lossless on restore.',
          );
        }
      }
    }
  }
  const sparseOmissions: string[] = [];
  for (const relPath of treeEntries.keys()) {
    const present = diskEntries.has(relPath);
    if (!present && isRestore && options.allowMissing) continue;
    const omittedOnRestore = shouldRestore?.(relPath) === false;
    if (present && omittedOnRestore && (!isRestore || sparseProfile?.ignoreCase !== undefined)) {
      return fail(
        'WORKTREE_UNSUPPORTED_STATE',
        'uncovered-files',
        `Materialized file "${relPath}" is outside the sparse profile and is not part of the lossless restore.`,
      );
    }
    if (!present && !(omittedOnRestore && (isRestore || skipWorktreePaths?.has(relPath)))) {
      return fail(
        'WORKTREE_UNSUPPORTED_STATE',
        'uncovered-files',
        `Snapshot file "${relPath}" is missing on disk (sparse checkout or concurrent modification).`,
      );
    }
    if (!present && !isRestore) sparseOmissions.push(relPath);
  }

  const regularPaths: string[] = [];
  for (const [relPath, treeEntry] of treeEntries) {
    const diskEntry = diskEntries.get(relPath);
    if (!diskEntry) continue;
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
      const diskExec = (diskEntry.stat.mode & 0o111n) !== 0n;
      const treeExec = treeEntry.mode === '100755';
      if (diskExec !== treeExec) {
        return fail(
          'WORKTREE_UNSUPPORTED_STATE',
          'executable-mode-mismatch',
          `File "${relPath}" executable mode on disk does not match Git tree mode (${treeEntry.mode}).`,
        );
      }
    }
    if (checkPermissions && !matchesPosixCheckoutMode(diskEntry.stat.mode, treeEntry.mode)) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'file-permissions-mismatch',
        `File "${relPath}" has POSIX permissions that Git checkout cannot reproduce.`);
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
      if (filter && filter !== 'lfs') {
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

    const expectedSize = toSafeByteSize(diskEntry.stat.size);
    if (expectedSize === null) {
      return fail('WORKTREE_UNSUPPORTED_STATE', 'unsupported-file-size', `File "${relPath}" size exceeds safe verification range.`);
    }
    const isLfs = attrs.get(relPath)?.filter === 'lfs';
    const digest = await hashFileRaw(diskEntry.fullPath, expectedSize, oidAlgorithm, fsOps, isLfs);
    if (BigInt(digest.size) !== diskEntry.stat.size) {
      return fail('HIBERNATE_FAILED', 'file-changed-during-verify', `File "${relPath}" changed while verifying lossless snapshot coverage.`);
    }
    if (isLfs) {
      const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + digest.lfsOid + '\nsize ' + digest.size + '\n';
      const pointerOid = createHash(oidAlgorithm).update('blob ' + pointer.length + '\0').update(pointer).digest('hex');
      const exactPointer = digest.pointer && digest.blobOid === treeEntry.oid;
      if (!options?.lfsFiles || (!exactPointer && pointerOid !== treeEntry.oid)) {
        return fail('WORKTREE_UNSUPPORTED_STATE', 'lfs-unsupported', 'Git LFS content cannot be verified against its canonical pointer.');
      }
      options.lfsFiles.push({ mode: treeEntry.mode, relPath, oid: digest.blobOid, size: digest.size });
      continue;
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

  if (!(await verifyDiskInventoryUnchanged(worktreePath, diskEntries, fsOps, checkPermissions))) {
    return fail(
      'WORKTREE_BUSY',
      'worktree-changed-during-verify',
      'Worktree files changed while verifying lossless snapshot coverage.',
    );
  }

  return { ok: true, diskEntries, sparseOmissions };
}

export async function presentLfsRecoveryFilesMatch(
  worktreePath: string, baseRepo: string, rawTree: string, fsOps: HibernateFsOps, checkPermissions: boolean,
  recoveryEnv?: Record<string, string>,
): Promise<boolean> {
  const result = await verifyLosslessWorktreeCoverageInternal(
    worktreePath, baseRepo, rawTree, rawTree.length, fsOps, { mode: 'restore', allowMissing: true, checkPermissions, recoveryEnv },
  );
  return result.ok;
}

export async function verifyLosslessWorktreeCoverage(
  worktreePath: string,
  baseRepo: string,
  snapshotTree: string,
  oidLength: number,
  fsOps: HibernateFsOps,
  options?: {
    mode?: 'pre-delete' | 'restore';
    recoveryEnv?: Record<string, string>;
    allowExtraFile?: (relPath: string) => Promise<boolean>;
    platform?: NodeJS.Platform;
    checkPermissions?: boolean;
    sparseProfile?: Pick<SparseWorktreeCheckoutProfile, 'sparsePaths' | 'ignoreCase'>;
    sparseSnapshot?: SparseSnapshot;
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
    await fsOps.lstat(path.join(worktreePath, '.worktree-keep'), { bigint: true });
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
  if (snapshot.untracked !== true || record.archive || (snapshot.conflictTree && !record.losslessVerify?.preserveBranch)) return false;
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${snapshot.head}^{tree}`], baseRepo);
    const headTree = stdout.trim();
    return Boolean(headTree) && snapshot.tree === headTree && snapshot.indexTree === headTree;
  } catch {
    return false;
  }
}

async function hashFileSha256(filePath: string, fsOps: HibernateFsOps): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const fh = await fsOps.open(filePath, 'r');
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

async function gitDirStagedStateMatches(
  gitDir: string,
  baseRepo: string,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
  fsOps: HibernateFsOps,
): Promise<boolean> {
  let gitDirStat: fsSync.BigIntStats;
  try {
    gitDirStat = await fsOps.lstat(gitDir, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) return false;

  const headPath = path.join(gitDir, 'HEAD');
  let headExists = false;
  try {
    const stat = await fsOps.lstat(headPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    headExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (headExists) {
    try {
      const { stdout: headOut } = await gitExec(['--git-dir', gitDir, 'rev-parse', '--verify', 'HEAD'], baseRepo);
      if (headOut.trim() !== snapshot.head) return false;
      if (snapshot.headRef !== undefined) {
        let currentHeadRef: string | null = null;
        try {
          const { stdout: refOut } = await gitExec(['--git-dir', gitDir, 'symbolic-ref', '-q', 'HEAD'], baseRepo);
          currentHeadRef = refOut.trim() || null;
        } catch (error) {
          if (!(error instanceof GitExecError && error.exitCode === 1)) return false;
        }
        if (currentHeadRef !== snapshot.headRef) return false;
      }
    } catch {
      return false;
    }
  }

  const indexPath = path.join(gitDir, 'index');
  let indexExists = false;
  try {
    const stat = await fsOps.lstat(indexPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    indexExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (indexExists) {
    const currentHash = await hashFileSha256(indexPath, fsOps);
    if (currentHash !== snapshot.indexHash) {
      try {
        const { stdout: treeOut } = await gitExec(
          ['--git-dir', gitDir, 'write-tree'],
          baseRepo,
          { extraEnv: { GIT_INDEX_FILE: indexPath, GIT_OPTIONAL_LOCKS: '0' } },
        );
        if (treeOut.trim() !== snapshot.indexTree) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

export async function residualFilesCovered(
  meta: WorktreeMeta,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
  fsOps: HibernateFsOps,
  options?: { gitDir?: string; platform?: NodeJS.Platform; headHistory?: WorktreeHeadHistory; checkPermissions?: boolean; sparseProfile?: SparseWorktreeCheckoutProfile },
): Promise<boolean> {
  const stagedSnapshot = options?.headHistory ? { ...snapshot, conflictTree: undefined } : snapshot;
  const checkPermissions = process.platform !== 'win32' && options?.checkPermissions === true;
  const historyMatches = (gitDir: string) => !options?.headHistory || worktreeHeadHistoryMatches(gitDir, options.headHistory, true);
  const oidAlgorithm: 'sha1' | 'sha256' = snapshot.head.length === 64 ? 'sha256' : 'sha1';
  let rootExists = true;
  try {
    const stat = await fsOps.lstat(meta.path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      rootExists = false;
    } else {
      throw error;
    }
  }
  if (!rootExists) {
    if (options?.gitDir) {
      const gitDirFailure = await assertNoUncapturedGitDirState(options.gitDir, fsOps, {
        allowMissing: true,
        platform: options.platform,
        sparseProfile: options.sparseProfile,
      });
      if (gitDirFailure) return false;
      if (!(await gitDirStagedStateMatches(options.gitDir, meta.baseRepo, snapshot, fsOps)) || !(await historyMatches(options.gitDir))) return false;
    }
    return true;
  }

  const [treeResult, diskResult] = await Promise.all([
    readTreeEntries(meta.baseRepo, snapshot.tree),
    walkWorktreeDisk(meta.path, fsOps, checkPermissions),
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
      const diskExec = (diskEntry.stat.mode & 0o111n) !== 0n;
      if (diskExec !== (treeEntry.mode === '100755')) return false;
    }
    if (checkPermissions && !matchesPosixCheckoutMode(diskEntry.stat.mode, treeEntry.mode)) return false;
    const expectedSize = toSafeByteSize(diskEntry.stat.size);
    if (expectedSize === null) return false;
    const digest = await hashFileRaw(diskEntry.fullPath, expectedSize, oidAlgorithm, fsOps);
    if (BigInt(digest.size) !== diskEntry.stat.size || digest.blobOid !== treeEntry.oid) return false;
  }

  if (!(await verifyDiskInventoryUnchanged(meta.path, diskResult.files, fsOps, checkPermissions))) return false;
  if (await gitMetadataUsable(meta.path)) {
    await assertWorktreeGitIdentity(meta);
    const gitState = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, { platform: options?.platform, sparseProfile: options?.sparseProfile });
    if (!gitState.ok) return false;
    if (options?.gitDir && normalizePathForCompare(gitState.gitDir) !== normalizePathForCompare(options.gitDir)) {
      const recordedGitDirFailure = await assertNoUncapturedGitDirState(options.gitDir, fsOps, {
        allowMissing: true,
        platform: options.platform,
        sparseProfile: options.sparseProfile,
      });
      if (recordedGitDirFailure) return false;
      if (!(await gitDirStagedStateMatches(options.gitDir, meta.baseRepo, snapshot, fsOps)) || !(await historyMatches(options.gitDir))) return false;
    }
    if (!(await worktreeStagedContentMatches(meta.path, stagedSnapshot)) || !(await historyMatches(gitState.gitDir))) return false;
  } else if (options?.gitDir) {
    const gitDirFailure = await assertNoUncapturedGitDirState(options.gitDir, fsOps, {
      allowMissing: true,
      platform: options.platform,
      sparseProfile: options.sparseProfile,
    });
    if (gitDirFailure) return false;
    if (!(await gitDirStagedStateMatches(options.gitDir, meta.baseRepo, snapshot, fsOps)) || !(await historyMatches(options.gitDir))) return false;
  }
  return verifyDiskInventoryUnchanged(meta.path, diskResult.files, fsOps, checkPermissions);
}

async function finishHibernationRemoval(
  record: WorktreeRecycleRecord,
  clean: boolean,
): Promise<void> {
  const snapshot = record.snapshot;
  if (snapshot && clean && !record.losslessVerify?.lfsTree && !snapshot.conflictTree && snapshot.commit !== snapshot.head && snapshot.ref.startsWith(SNAPSHOT_REF_PREFIX)) {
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
  if (meta.pendingCommit !== undefined) {
    return fail('WORKTREE_BUSY', 'checkout-pending', 'Worktree checkout has not been materialized.');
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
    await fsOps.lstat(worktreePath, { bigint: true });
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
  const sparseResolution = await resolveExpectedSparseProfile(meta);
  if (!sparseResolution.ok) return sparseResolution;
  const uncapturedPreflight = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, { sparseProfile: sparseResolution.sparseProfile });
  if (!uncapturedPreflight.ok) return uncapturedPreflight;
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
      { maxBuffer: GIT_LISTING_MAX_BUFFER, disableFsMonitor: true },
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

export function estimateHibernationSavings(
  files: Iterable<Pick<DiskEntry['stat'], 'nlink' | 'blocks'>>,
  lfsFiles: readonly LfsRecoveryFile[],
) {
  let checkoutBytes = 0n;
  for (const file of files) {
    if (file.nlink === 1n && file.blocks > 0n) checkoutBytes += file.blocks * 512n;
  }
  const unique = new Map(lfsFiles.map(file => [file.oid, file.size]));
  let backupBytes = BigInt(unique.size) * 4096n;
  for (const size of unique.values()) backupBytes += BigInt(size);
  backupBytes += backupBytes / 100n;
  const reclaimableBytes = checkoutBytes - backupBytes;
  return { checkoutBytes, backupBytes, reclaimableBytes,
    worthwhile: reclaimableBytes >= 64n * 1024n ** 2n && reclaimableBytes * 10n >= checkoutBytes };
}

function* diskStats(entries: Map<string, DiskEntry>) {
  for (const { stat } of entries.values()) yield stat;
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

            const journalRoot = recycleJournalRoot();
            const previous = await readRecycleRecord(meta.path);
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
            const sparseResolution = await resolveExpectedSparseProfile(meta);
            if (!sparseResolution.ok) return sparseResolution;
            const expectedSparseProfile = sparseResolution.sparseProfile;
            const uncapturedBefore = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, {
              ...(ports.platform ? { platform: ports.platform } : {}),
              sparseProfile: expectedSparseProfile,
            });
            if (!uncapturedBefore.ok) return uncapturedBefore;

            const record = await newRecycleRecord(meta);
            record.directoryIdentity = identity;
            record.losslessVerify = { preserveBranch: true };
            if (expectedSparseProfile) record.losslessSparseProfile = expectedSparseProfile;
            const checkPermissions = process.platform !== 'win32';
            if (checkPermissions) record.standardPosixCheckoutPermissions = true;

            let snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>;
            let headHistory: WorktreeHeadHistory;
            try {
              headHistory = await readWorktreeHeadHistory(uncapturedBefore.gitDir);
              if (headHistory.size && !(await canPublishHeadHistory(uncapturedBefore.gitDir, fsOps))) {
                return fail('WORKTREE_UNSUPPORTED_STATE', 'git-history-publication-unsupported', 'Worktree Git directory cannot safely restore private Git history.');
              }
              snapshot = await captureWorktreeContent(
                meta.path,
                `${SNAPSHOT_REF_PREFIX}${record.id}/${randomUUID()}`,
                { includeUntracked: true, headHistory },
              );
            } catch (error) {
              if (error instanceof WorktreeUnmergedIndexError) {
                return fail('WORKTREE_UNSUPPORTED_STATE', 'unmerged-index', 'Worktree has unresolved merge conflicts.');
              }
              if (error instanceof WorktreeHeadHistoryError) {
                return fail('WORKTREE_UNSUPPORTED_STATE', 'uncaptured-git-state', error.message);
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

            const stagedSnapshot = { ...snapshot, conflictTree: undefined };
            const releaseCapturedSnapshot = async () => {
              if (await releaseSnapshotRef(meta.baseRepo, snapshot) && record.losslessVerify?.lfsTree) {
                await releaseLfsRecovery(snapshot).catch(() => undefined);
              }
            };

            const clean = await isSnapshotClean(meta.baseRepo, record, snapshot);
            if (options?.requireClean && !clean) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_DIRTY', 'dirty-worktree', 'Worktree has uncommitted changes and require_clean is enabled.');
            }

            const verifyOptions = {
              platform: ports.platform,
              checkPermissions,
              sparseProfile: expectedSparseProfile,
              sparseSnapshot: snapshot,
            };
            const lfsFiles: LfsRecoveryFile[] = [];
            const coverage = await verifyLosslessWorktreeCoverageInternal(
              meta.path,
              meta.baseRepo,
              snapshot.tree,
              snapshot.head.length,
              fsOps,
              { ...verifyOptions, lfsFiles },
            );
            if (!coverage.ok) {
              await releaseCapturedSnapshot();
              return coverage;
            }

            if (options?.lastFileActivityCutoff !== undefined) {
              for (const stat of diskStats(coverage.diskEntries)) {
                if (Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs)) > options.lastFileActivityCutoff) {
                  await releaseCapturedSnapshot();
                  return fail('WORKTREE_BUSY', 'recent-checkout-activity', 'Checkout files were modified recently.');
                }
              }
            }
            if (lfsFiles.length) {
              if (options?.automatic && !estimateHibernationSavings(diskStats(coverage.diskEntries), lfsFiles).worthwhile) {
                await releaseCapturedSnapshot();
                return fail('WORKTREE_UNSUPPORTED_STATE', 'low-reclaimable-space', 'LFS backup would offset the reclaimed disk space.');
              }
              try {
                record.losslessVerify.lfsTree = await pinLfsRecovery(meta.path, snapshot, lfsFiles);
              } catch {
                await releaseCapturedSnapshot();
                return fail('HIBERNATE_FAILED', 'lfs-backup-failed', 'Could not preserve Git LFS data. The checkout has been kept.');
              }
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
            const uncapturedBeforeRemove = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, verifyOptions);
            if (!uncapturedBeforeRemove.ok) {
              await releaseCapturedSnapshot();
              return uncapturedBeforeRemove;
            }
            const resolvedGitDir = uncapturedBeforeRemove.gitDir;
            if (!(await worktreeContentMatches(meta.path, stagedSnapshot))) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'worktree-changed-before-removal', 'Worktree content changed while preparing hibernation.');
            }
            const recheckedLfs: LfsRecoveryFile[] = [];
            const recheckCoverage = await verifyLosslessWorktreeCoverageInternal(
              meta.path,
              meta.baseRepo,
              snapshot.tree,
              snapshot.head.length,
              fsOps,
              { ...verifyOptions, lfsFiles: recheckedLfs },
            );
            if (!recheckCoverage.ok) {
              await releaseCapturedSnapshot();
              return recheckCoverage;
            }
            if (recheckedLfs.length !== lfsFiles.length || recheckedLfs.some((file, index) =>
              file.oid !== lfsFiles[index].oid || file.relPath !== lfsFiles[index].relPath)) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'lfs-content-changed', 'Git LFS files changed while preparing hibernation.');
            }
            const uncapturedAfterRecheck = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, verifyOptions);
            if (!uncapturedAfterRecheck.ok) {
              await releaseCapturedSnapshot();
              return uncapturedAfterRecheck;
            }
            if (!(await verifyDiskInventoryUnchanged(meta.path, recheckCoverage.diskEntries, fsOps, checkPermissions))) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'worktree-changed-during-verify', 'Worktree files changed right before removal.');
            }
            if (!(await worktreeStagedContentMatches(meta.path, stagedSnapshot))
              || !(await worktreeHeadHistoryMatches(uncapturedAfterRecheck.gitDir, headHistory))) {
              await releaseCapturedSnapshot();
              return fail('WORKTREE_BUSY', 'worktree-changed-before-removal', 'Worktree HEAD or index changed while preparing hibernation.');
            }
            try {
              assertBoundary();
            } catch (error) {
              await releaseCapturedSnapshot();
              return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
            }

            record.snapshot = snapshot;
            record.removalDiscardable = [];
            record.removingSince = Date.now();
            record.phase = 'removing';
            await writeRecycleRecord(record, journalRoot);

            const cancelRemoval = async () => {
              await rollBackUnstartedRemoval(journalRoot, record, previous);
              await releaseCapturedSnapshot();
            };
            const verifyBeforeRemoval = async (): Promise<HibernateFailureResult | null> => {
              try {
                assertBoundary();
              } catch (error) {
                return fail('OWNER_CHANGED', 'admission-revoked', error instanceof Error ? error.message : String(error));
              }
              const uncaptured = await assertNoUncapturedWorktreeGitState(meta.path, fsOps, verifyOptions);
              if (!uncaptured.ok) return uncaptured;
              if (normalizePathForCompare(uncaptured.gitDir) !== normalizePathForCompare(resolvedGitDir)
                || !(await worktreeStagedContentMatches(meta.path, stagedSnapshot))
                || !(await worktreeHeadHistoryMatches(resolvedGitDir, headHistory))) {
                return fail(
                  'WORKTREE_BUSY',
                  'worktree-changed-before-removal',
                  'Worktree HEAD or index changed right before removal; checkout preserved.',
                );
              }
              if (!(await verifyDiskInventoryUnchanged(meta.path, recheckCoverage.diskEntries, fsOps, checkPermissions))) {
                return fail(
                  'WORKTREE_BUSY',
                  'worktree-changed-before-removal',
                  'Worktree files changed right before removal; checkout preserved.',
                );
              }
              if (recheckCoverage.sparseOmissions.length > 0) {
                const currentSkipPaths = await readSkipWorktreePaths(meta.path);
                if (recheckCoverage.sparseOmissions.some((relPath) => !currentSkipPaths.has(relPath))) {
                  return fail(
                    'WORKTREE_BUSY',
                    'worktree-changed-before-removal',
                    'Sparse index flags changed right before removal; worktree preserved.',
                  );
                }
              }
              return checkAdmitted();
            };
            const verificationFailure = await verifyBeforeRemoval().catch(async (error: unknown) => {
              await cancelRemoval();
              throw error;
            });
            if (verificationFailure) {
              await cancelRemoval();
              return verificationFailure;
            }

            const assertRemoval = () => {
              assertBoundary();
              options?.assertIdleBeforeRemove?.();
            };
            let removeMayHaveStarted = false;
            const onRemoveSpawn = () => {
              removeMayHaveStarted = true;
            };
            try {
              if (useMultiboxForRemove) {
                await gitExec(removeArgs, meta.baseRepo, {
                  extraEnv: buildMultiboxGitEnv(),
                  assertBeforeSpawn: assertRemoval,
                  onSpawn: onRemoveSpawn,
                });
              } else {
                await gitExec(removeArgs, meta.baseRepo, { assertBeforeSpawn: assertRemoval, onSpawn: onRemoveSpawn });
              }
            } catch (error) {
              if (!removeMayHaveStarted) {
                await cancelRemoval();
                try {
                  assertBoundary();
                } catch (boundaryError) {
                  return fail('OWNER_CHANGED', 'admission-revoked', boundaryError instanceof Error ? boundaryError.message : String(boundaryError));
                }
                throw error;
              }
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
              const uncapturedBeforeFallbackRm = await assertNoUncapturedGitDirState(resolvedGitDir, fsOps, {
                allowMissing: true,
                platform: ports.platform,
                sparseProfile: expectedSparseProfile,
              });
              if (uncapturedBeforeFallbackRm) return uncapturedBeforeFallbackRm;
              if (!(await gitDirStagedStateMatches(resolvedGitDir, meta.baseRepo, snapshot, fsOps))
                || !(await worktreeHeadHistoryMatches(resolvedGitDir, headHistory, true))) {
                return fail('HIBERNATE_FAILED', 'residual-files-changed', 'Worktree staged HEAD or index changed before fallback removal; recovery journal preserved.');
              }
              if (!(await residualFilesCovered(meta, snapshot, fsOps, { ...verifyOptions, gitDir: resolvedGitDir, headHistory }))) {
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
              options?.assertIdleBeforeRemove?.();
              await fsOps.rm(meta.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            }

            if (await directoryIdentity(meta.path, fsOps) !== null) {
              return fail('HIBERNATE_FAILED', 'directory-still-present', 'Worktree directory remained on disk after removal.');
            }
            const uncapturedBeforePrune = await assertNoUncapturedGitDirState(resolvedGitDir, fsOps, {
              allowMissing: true,
              platform: ports.platform,
              sparseProfile: expectedSparseProfile,
            });
            if (uncapturedBeforePrune) return uncapturedBeforePrune;
            if (!(await gitDirStagedStateMatches(resolvedGitDir, meta.baseRepo, snapshot, fsOps))
              || !(await worktreeHeadHistoryMatches(resolvedGitDir, headHistory, true))) {
              return fail('WORKTREE_BUSY', 'worktree-changed-before-removal', 'Worktree gitdir HEAD or index changed before prune.');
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
