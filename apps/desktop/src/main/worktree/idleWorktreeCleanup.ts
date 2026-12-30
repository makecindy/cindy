import { CANDIDATE_SIZE_BUDGET_MS, STORAGE_CHECKOUT_SAMPLE, STORAGE_OVERVIEW_PROBE_CANDIDATES, STORAGE_PROBE_CANDIDATES, startWorktreeProbeMetric, withWorktreeProbeEntry, readWorktreeStorageCursor, writeWorktreeStorageCursor, shareWorktreeProbeScan, worktreeViewSignal } from './worktreeProbeDemand.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import nodeFs from 'node:fs/promises';
import path from 'node:path';

import { addReclaimedWorktreeBytes } from '../../shared/worktreeWorkspaceClutter';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';
import type {
  WorktreeCleanupCandidate,
  WorktreeCleanupCandidatesResponse,
  WorktreeDirectCleanupItemResult,
  WorktreeDirectCleanupRequest,
  WorktreeDirectCleanupResult,
  WorktreeRepoStorageOverview,
  WorktreeStorageOverviewResponse,
  WorktreeStoragePageRequest,
} from '../../shared/worktreeWorkspaceClutter';
import { isHostClientMode } from '../host-client-mode.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';
import { parseHeadContent } from '../git-context/headReader.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';
import { createLogger } from '../logger';
import { getWorktreeAutoCleanupPolicy } from './autoCleanupPolicyCore';
import { hasActiveGitOperation, resolveWorktreeGitDirFast } from './conflictSnapshot';
import { captureWorktreeContent, hasTrackedPathsMaskedByIndex } from './contentSnapshot';
import { resolveExistingDirectory } from './existingDirectory';
import { createGitUnavailableCheck, isGitSpawnEnoent } from './gitAvailability';
import { gitExec, GitExecError } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { runWithLowPriorityGit } from './gitPriority';
import { createGitProbeCircuit, isGitTimeoutError, type GitProbeCircuit } from './gitProbeBreaker';
import {
  hasLiveSessionReference,
  loadLiveSessionPathKeys,
  type LiveSessionPathKeys,
} from './liveSessionRefs';
import { buildMultiboxGitEnv, buildMultiboxRemoveArgs, shouldUseMultibox } from './multibox';
import {
  listRecycleRecords,
  readRecycleRecord,
  writeRecycleRecord,
  type WorktreeRecycleRecord,
} from './recycleJournal';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { removeDirectoryWithBoundedRetries } from './removeDirectory';
import {
  readDirectoryIdentity,
  verifyFailedRecycleResidual,
  type ResidualRecoveryCheck,
} from './residualRecovery';
import {
  reapAbandonedWorktreeRuntimeLeases,
  readWorktreeRuntimePaths,
} from './runtimeLeases';
import { hasKeepSentinel } from './safety';
import * as store from './worktreeStore';
import { backgroundWorktreeCommand, waitForWorktreeProbe, WorktreeProbeCache, worktreeProbeQueue, type WorktreeProbeQueue } from './worktreeProbeQueue.js';
import { measureWindowsDirectory } from './windowsDirectorySizeCore.js';
import { measureWorktreeSize, preferredEstimate, WORKTREE_SIZE_TTL_MS, WorktreeSizeQueue, type WorktreeListingSizeMode, type WorktreeSizeEstimate, type WorktreeSizeMode } from './worktreeSizeQueue.js';

let fs: typeof nodeFs = nodeFs;
export function configureWorktreeCleanupFs(next: typeof nodeFs): void { fs = next; }

type RuntimeGuard = <T>(task: (isHeld: () => boolean) => Promise<T>) => Promise<T>;
let runtimeGuard: RuntimeGuard = (task) => task(() => false);
export function configureWorktreeCleanupRuntimeGuard(next: RuntimeGuard): void { runtimeGuard = next; }
const log = createLogger('idleWorktreeCleanup');

interface MacImportantCapacityNative {
  volumeAvailableCapacityForImportantUsage(path: string): number | null;
}

let macImportantCapacityNative: MacImportantCapacityNative | null | undefined;
let macImportantCapacityNativePath: string | null | undefined;
let macImportantCapacityQueryWarned = false;

export function configureMacImportantCapacityNativePath(next: string | null | undefined): void {
  macImportantCapacityNativePath = next;
  macImportantCapacityNative = undefined;
  macImportantCapacityQueryWarned = false;
}

function macNativeErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function macNativeFailureReason(error: unknown, modulePath?: string): string {
  const code = macNativeErrorCode(error);
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  const firstLine = message.split('\n', 1)[0] ?? '';
  if (
    (code === 'ENOENT' || code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') &&
    modulePath &&
    firstLine.includes(modulePath.toLowerCase())
  ) {
    return 'optional-module-missing';
  }
  if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') return 'native-dependency-missing';
  if (code === 'CINDY_MACOS_DISK_SPACE_QUERY_FAILED') return 'capacity-query-failed';
  if (code === 'ERR_DLOPEN_FAILED') {
    if (/(?:wrong|invalid|unsupported).*(?:arch|architecture)|mach-o/.test(message)) return 'architecture-mismatch';
    if (/sign|library validation/.test(message)) return 'code-signature-validation';
    return 'native-loader-rejected-module';
  }
  if (code === 'EACCES' || code === 'EPERM') return 'native-module-access-denied';
  return 'native-module-unavailable';
}

function readMacImportantCapacity(pathname: string): number | null {
  if (macImportantCapacityNative === undefined) {
    const modulePath = macImportantCapacityNativePath !== undefined
      ? macImportantCapacityNativePath
      : typeof process.resourcesPath === 'string'
        ? path.join(process.resourcesPath, 'tools/macos-disk-space/cindy-macos-disk-space.node')
        : null;
    if (!modulePath) {
      macImportantCapacityNative = null;
    } else {
      try {
        const moduleFile = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
        const native = createRequire(moduleFile)(modulePath) as Partial<MacImportantCapacityNative>;
        if (typeof native.volumeAvailableCapacityForImportantUsage !== 'function') {
          macImportantCapacityNative = null;
          log.warn('macOS disk-space native module fallback', {
            stage: 'validate',
            reason: 'missing-capacity-export',
          });
        } else {
          macImportantCapacityNative = native as MacImportantCapacityNative;
        }
      } catch (error) {
        macImportantCapacityNative = null;
        if (macNativeFailureReason(error, modulePath) !== 'optional-module-missing') {
          log.warn('macOS disk-space native module fallback', {
            stage: 'load',
            reason: macNativeFailureReason(error, modulePath),
          });
        }
      }
    }
  }
  try {
    return macImportantCapacityNative?.volumeAvailableCapacityForImportantUsage(pathname) ?? null;
  } catch (error) {
    if (!macImportantCapacityQueryWarned) {
      macImportantCapacityQueryWarned = true;
      log.warn('macOS disk-space native module fallback', {
        stage: 'invoke',
        reason: macNativeFailureReason(error),
      });
    }
    return null;
  }
}

const CINDY_BRANCH_PATTERN = /^(?:cindy|xdt)\//;
const DU_TIMEOUT_MS = 2_000;
const BACKGROUND_DU_TIMEOUT_MS = 45_000;
const WINDOWS_SIZE_TIMEOUT_MS = 120_000;
const WALK_TIME_BUDGET_MS = 1_500;
const WALK_MAX_ENTRIES = 40_000;
const PROBE_CONCURRENCY = 4;
const OVERVIEW_REPO_CONCURRENCY = 2;
const OVERVIEW_MAX_CONCURRENT_GIT = 4;
const AUTO_CLEANUP_REPO_CONCURRENCY = 1;
const AUTO_CLEANUP_MAX_CONCURRENT_GIT = 2;
const MAX_OVERVIEW_REPOS = 24;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GIT_READ_OPTS = {
  timeoutMs: 5_000,
  disableFsMonitor: true,
  avoidMacGitInstallPrompt: true,
  extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
};
const GIT_LISTING_READ_OPTS = { ...GIT_READ_OPTS, maxBuffer: GIT_LISTING_MAX_BUFFER };
const LOCKED_REMOVAL_ERRNO_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const LOCKED_REMOVAL_STDERR_PATTERN =
  /permission denied|device or resource busy|resource busy|being used by another process|access is denied|editor has .+ open|datastore still has its database open|failed to delete|could not unlink|unable to unlink/i;

async function hasOwnGitLink(wtPath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(wtPath, '.git'), { bigint: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

function classifyDirectCleanupRemovalFailure(err: unknown): 'file-locked' | 'failed' {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code && LOCKED_REMOVAL_ERRNO_CODES.has(code)) return 'file-locked';
  const causeCode = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof causeCode === 'string' && LOCKED_REMOVAL_ERRNO_CODES.has(causeCode)) {
    return 'file-locked';
  }
  const text = err instanceof GitExecError
    ? `${err.stderr}\n${err.message}`
    : err instanceof Error
      ? err.message
      : String(err);
  if (LOCKED_REMOVAL_STDERR_PATTERN.test(text)) return 'file-locked';
  return 'failed';
}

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

function createConcurrencyLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function wrapGitExecWithLimiter(
  exec: typeof gitExec,
  limit: number,
): typeof gitExec {
  const runLimited = createConcurrencyLimiter(limit);
  return (args, cwd, opts) => runLimited(() => exec(args, cwd, opts));
}

export interface ParsedPorcelainWorktree {
  path: string;
  head?: string;
  branch?: string;
  locked?: boolean;
  prunable?: boolean;
}

export function parseMainPorcelainBranch(porcelain: string): string | undefined {
  const isNul = porcelain.includes('\0');
  const firstBlock = (isNul ? porcelain.split('\0\0') : porcelain.split(/\r?\n\r?\n/))[0];
  if (!firstBlock?.trim()) return undefined;
  const lines = isNul ? firstBlock.split('\0') : firstBlock.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('branch refs/heads/')) {
      const branch = line.slice('branch refs/heads/'.length).trim();
      return branch || undefined;
    }
  }
  return undefined;
}

function localBranchNameFromRef(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  if (ref.startsWith('refs/remotes/origin/')) {
    return ref.slice('refs/remotes/origin/'.length) || undefined;
  }
  if (ref.startsWith('refs/heads/')) {
    return ref.slice('refs/heads/'.length) || undefined;
  }
  return undefined;
}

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
    let head: string | undefined;
    let branch: string | undefined;
    let locked = false;
    let prunable = false;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        const rawPath = line.slice('worktree '.length);
      wtPath = isNul ? rawPath : rawPath.trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice(5).trim();
      } else if (line.startsWith('branch refs/heads/')) {
        branch = line.slice('branch refs/heads/'.length).trim();
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }
    if (!wtPath) continue;
    if (i === 0 || normalizePathKey(wtPath) === repoRootKey) continue;
    out.push({
      path: wtPath,
      ...(head ? { head } : {}),
      ...(branch ? { branch } : {}),
      ...(locked ? { locked: true } : {}),
      ...(prunable ? { prunable: true } : {}),
    });
  }
  return out;
}

function isNonRepositoryError(error: unknown): boolean {
  return error instanceof GitExecError && error.exitCode === 128 && !error.timedOut && !error.aborted &&
    /^(?:fatal:\s*)?not a git repository(?:\s*\(|\s*$)/i.test(error.stderr.trim());
}

const overviewCheckKey = Symbol('worktree-overview-check');

export async function runOverviewDirectoryCheck(
  directory: string,
  demand: AbortSignal | undefined,
  check: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (demand?.aborted) return;
  const deadline = performance.now() + 5_000;
  const limit = new AbortController();
  const signal = demand ? AbortSignal.any([demand, limit.signal]) : limit.signal;
  const timer = setTimeout(() => limit.abort(), 5_000);
  let started = false;
  try {
    while (!started && !signal.aborted) {
      await waitForWorktreeProbe(runBoundedWorkdirOperation(
        directory, overviewCheckKey, deadline - performance.now(), async () => {
          started = true;
          if (!signal.aborted) await check(signal);
        },
      ), signal);
    }
  } finally {
    clearTimeout(timer);
    limit.abort();
  }
}

export async function countDeniedManagedDirectories(roots: readonly string[], requestSignal: AbortSignal | undefined): Promise<number> {
  if (process.platform === 'win32' || roots.length === 0) return 0;
  let denied = 0;
  const isDenied = async (directory: string, signal: AbortSignal) => {
    try {
      if (!(await fs.lstat(directory, { bigint: true })).isDirectory() || signal.aborted) return false;
      if (await fs.realpath(directory) !== directory || signal.aborted) return false;
    } catch {
      return false;
    }
    return fs.lstat(directory + path.sep + '.', { bigint: true }).then(() => false,
      error => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''));
  };
  try {
    await runOverviewDirectoryCheck(roots[0], requestSignal, async signal => {
      for (const root of roots) {
        for (const name of MANAGED_WORKTREE_DIR_NAMES) {
          if (signal.aborted) return;
          if (await isDenied(path.join(root, name), signal)) {
            if (!signal.aborted) denied += 1;
            break;
          }
        }
      }
    });
  } catch {
    return denied;
  }
  return denied;
}

async function hasNoUnreadableGitMetadata(physical: string, signal: AbortSignal): Promise<boolean> {
  const readEntry = (target: string) => fs.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  const gitDir = path.join(physical, '.git');
  if (!(await readEntry(gitDir))?.isDirectory()) return true;
  for (const name of ['HEAD', 'objects', 'refs']) {
    if (signal.aborted) return false;
    const target = path.join(gitDir, name);
    const entry = await readEntry(target);
    if (signal.aborted) return false;
    if (name === 'HEAD' ? entry?.isFile() : entry?.isDirectory()) {
      await fs.access(target, name === 'HEAD' ? nodeFs.constants.R_OK : nodeFs.constants.X_OK);
    }
  }
  return true;
}

export async function isConfirmedNonRepository(error: unknown, physical: string, signal?: AbortSignal): Promise<boolean> {
  if (!isNonRepositoryError(error) || signal?.aborted) return false;
  let confirmed = false;
  try {
    await runOverviewDirectoryCheck(physical, signal, async current => {
      const readable = await hasNoUnreadableGitMetadata(physical, current).catch(() => false);
      if (!current.aborted) confirmed = readable;
    });
  } catch {
    return false;
  }
  return confirmed;
}

export function isVanishedGitDir(error: unknown): boolean {
  return error instanceof GitExecError && error.exitCode === 128 && !error.timedOut && !error.aborted &&
    /^(?:fatal:\s*)?(?:not a git repository|gitfile does not point to a valid repository):\s/i.test(error.stderr.trim());
}

const REPOSITORY_CHECK_WARN_INTERVAL_MS = 30_000;
const MAX_REPOSITORY_CHECK_WARN_KINDS = 16;
const repositoryCheckWarnings = new Map<string, { lastAt: number; suppressed: number }>();
let repositoryCheckWarnEpoch: number | undefined;

export function _resetRepositoryCheckWarningsForTest(): void { repositoryCheckWarnings.clear(); }

export function logRepositoryCheckFailure(error: unknown): void {
  if (!(error instanceof GitExecError) || error.aborted) return;
  const expiredBeforeSpawn = error.timedOut && error.stderr === 'Git operation deadline exceeded';
  if (error.exitCode === null && !expiredBeforeSpawn) return;
  const command = ['rev-parse', 'worktree'].find(name => error.args.includes(name)) ?? 'other';
  const { exitCode } = error;
  const epoch = getCurrentDbClientSnapshot()?.clientEpoch;
  if (epoch !== repositoryCheckWarnEpoch) {
    repositoryCheckWarnEpoch = epoch;
    repositoryCheckWarnings.clear();
  }
  const kind = `${command}:${exitCode}`;
  const now = Date.now();
  const state = repositoryCheckWarnings.get(kind);
  if (state && now >= state.lastAt && now - state.lastAt < REPOSITORY_CHECK_WARN_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  repositoryCheckWarnings.delete(kind);
  repositoryCheckWarnings.set(kind, { lastAt: now, suppressed: 0 });
  if (repositoryCheckWarnings.size > MAX_REPOSITORY_CHECK_WARN_KINDS) {
    const oldest = repositoryCheckWarnings.keys().next().value;
    if (oldest !== undefined) repositoryCheckWarnings.delete(oldest);
  }
  log.warn('worktree repository check failed', {
    command, exitCode, ...(state?.suppressed ? { suppressed: state.suppressed } : {}),
  });
}

async function resolveMainRepoRoot(
  input: string,
  exec: typeof gitExec,
  realpathFn: (p: string) => Promise<string>,
  options: { requireGitRepo: true; rejectUnverified?: boolean; signal?: AbortSignal; deps?: IdleCleanupDeps },
): Promise<string | null>;
async function resolveMainRepoRoot(
  input: string,
  exec: typeof gitExec,
  realpathFn: (p: string) => Promise<string>,
  options?: { requireGitRepo?: false },
): Promise<string>;
async function resolveMainRepoRoot(
  input: string,
  exec: typeof gitExec,
  realpathFn: (p: string) => Promise<string>,
  options?: { requireGitRepo?: boolean; rejectUnverified?: boolean; signal?: AbortSignal; deps?: IdleCleanupDeps },
): Promise<string | null> {
  const physical = await resolveExistingDirectory(input, realpathFn);
  if (!physical) {
    if (options?.requireGitRepo && !options.rejectUnverified) return null;
    throw Object.assign(new Error(`Repository directory does not exist: ${input}`), { code: 'ENOENT' });
  }
  if (options?.requireGitRepo) exec = beginRepoScan(physical, options.deps).track(exec);
  let confirmedNotGitOrMissing = false;
  let resolvedCommonDir: string | null = null;
  try {
    const commonRaw = (
      await exec(['rev-parse', '--path-format=absolute', '--git-common-dir'], physical, GIT_READ_OPTS)
    ).stdout.trim();
    if (commonRaw) {
      const commonDir = await safeRealpath(commonRaw, realpathFn);
      resolvedCommonDir = commonDir;
      if (path.basename(commonDir).toLowerCase() === '.git') {
        return await safeRealpath(path.dirname(commonDir), realpathFn);
      }
    }
  } catch (err) {
    if (options?.requireGitRepo && (isGitSpawnEnoent(err) || isGitTimeoutError(err))) throw err;
    if (options?.rejectUnverified && !(await isConfirmedNonRepository(err, physical, options.signal))) {
      options.signal?.throwIfAborted();
      throw err;
    }
    if (
      err instanceof GitExecError &&
      (err.exitCode === 128 || (err.exitCode === null && err.cause?.code === 'ENOENT'))
    ) {
      confirmedNotGitOrMissing = true;
    }
  }
  if (confirmedNotGitOrMissing) {
    return options?.requireGitRepo ? null : physical;
  }
  try {
    const topRaw = (
      await exec(['rev-parse', '--show-toplevel'], physical, GIT_READ_OPTS)
    ).stdout.trim();
    if (topRaw) return await safeRealpath(topRaw, realpathFn);
  } catch (err) {
    if (resolvedCommonDir) {
      return resolvedCommonDir;
    }
    if (options?.requireGitRepo && isGitSpawnEnoent(err)) throw err;
    if (
      options?.requireGitRepo &&
      err instanceof GitExecError &&
      (err.exitCode === 128 || (err.exitCode === null && err.cause?.code === 'ENOENT'))
    ) {
      return null;
    }
  }
  return resolvedCommonDir ?? physical;
}

export function isDirectManagedWorktreeChild(physicalRepo: string, physicalWorktree: string): boolean {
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

async function estimateViaDuPosix(dirPath: string, mode: WorktreeSizeMode, signal?: AbortSignal, onStart?: () => void) {
  const background = mode === 'background' || mode === 'manual';
  const { command, prefix } = backgroundWorktreeCommand('du');
  if (signal?.aborted) return null;
  return new Promise<{ bytes: number; approximate: boolean } | null>((resolve) => {
    let estimate: { bytes: number; approximate: boolean } | null = null;
    const started = execFile(
      command,
      [...prefix, '-sk', dirPath],
      { timeout: background ? BACKGROUND_DU_TIMEOUT_MS : DU_TIMEOUT_MS, maxBuffer: 64 * 1024, signal },
      (err, stdout) => {
        const match = !err && /^\s*(\d+)/.exec(stdout);
        const kb = match ? Number(match[1]) : NaN;
        if (Number.isFinite(kb)) estimate = { bytes: kb * 1024, approximate: false };
      },
    );
    if (started.pid !== undefined) onStart?.();
    const finish = started.pid === undefined ? undefined : startWorktreeProbeMetric('du');
    started.once('close', () => {
      finish?.();
      resolve(estimate);
    });
  });
}

async function estimateViaBoundedWalk(
  dirPath: string, signal?: AbortSignal,
): Promise<{ bytes: number; approximate: boolean } | null> {
  const deadline = Date.now() + WALK_TIME_BUDGET_MS;
  let totalBytes = 0n;
  let seen = 0;
  let approximate = false;
  const stack: string[] = [dirPath];

  while (stack.length > 0) {
    if (signal?.aborted) return null;
    if (seen >= WALK_MAX_ENTRIES || Date.now() >= deadline) {
      approximate = true;
      break;
    }
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      if (current === dirPath) return null;
      approximate = true;
      continue;
    }
    for (const entry of entries) {
      if (signal?.aborted) return null;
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
        approximate = true;
      }
    }
  }
  const safeNum = totalBytes > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(totalBytes);
  return { bytes: safeNum, approximate };
}

const sizeQueueDeps: ConstructorParameters<typeof WorktreeSizeQueue>[0] = {
  async identify(dirPath) {
    try {
      const stat = await fs.lstat(dirPath, { bigint: true });
      return stat.isDirectory() && !stat.isSymbolicLink()
        ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
        : null;
    } catch {
      return null;
    }
  },
  measure(dirPath, mode, signal, onStart) {
    const walk = async () => {
      if (signal?.aborted) return null;
      onStart?.();
      return estimateViaBoundedWalk(dirPath, signal);
    };
    const measureWindows = async () => {
      const size = await measureWindowsDirectory(dirPath, {
        timeoutMs: WINDOWS_SIZE_TIMEOUT_MS,
        signal,
        onStart: () => {
          onStart?.();
          return startWorktreeProbeMetric('robocopy');
        },
      });
      return size === 'unavailable' ? walk() : size;
    };
    return measureWorktreeSize(
      mode,
      process.platform,
      process.platform === 'win32' ? measureWindows : () => estimateViaDuPosix(dirPath, mode, signal, onStart),
      walk,
    );
  },
};
const worktreeSizeQueue = new WorktreeSizeQueue(sizeQueueDeps);
const quickSizeQueue = new WorktreeSizeQueue(sizeQueueDeps);
const listingSizeQueue = process.platform === 'win32' ? quickSizeQueue : worktreeSizeQueue;

async function estimateListingDiskBytes(
  dirPath: string, mode: WorktreeSizeMode = 'background', onPending?: () => void, signal?: AbortSignal, refresh?: boolean,
): Promise<WorktreeSizeEstimate | null> {
  if (listingSizeQueue === worktreeSizeQueue) return estimateDirectoryDiskBytes(dirPath, mode, onPending, signal, refresh);
  const measured = await estimateDirectoryDiskBytes(dirPath, 'cache-only', onPending);
  const quickMode = mode === 'cache-only' || isReusableEstimate(measured, refresh) ? 'cache-only' : 'quick';
  return preferredEstimate(measured, await quickSizeQueue.read(
    normalizePathKey(dirPath), dirPath, quickMode, onPending, signal, refresh,
  ));
}

function isReusableEstimate(estimate: WorktreeSizeEstimate | null, refresh = false): boolean {
  return estimate !== null && !refresh && Date.now() - estimate.measuredAt < WORKTREE_SIZE_TTL_MS;
}

function listingSizeNeeds(check: 'wouldSchedule' | 'needsProbe', key: string, identity: string, refresh = false): boolean {
  if (listingSizeQueue === worktreeSizeQueue) {
    return check === 'needsProbe' ? worktreeSizeQueue.needsProbe(key, identity) : worktreeSizeQueue.wouldSchedule(key, identity, refresh);
  }
  const measured = worktreeSizeQueue.lastEstimate(key);
  if (check === 'needsProbe') return !measured && quickSizeQueue.needsProbe(key, identity);
  return !isReusableEstimate(measured, refresh) && quickSizeQueue.wouldSchedule(key, identity, refresh);
}

const yieldingSizes = new Set<AbortController>();

function yieldSizeMeasurements(): void {
  for (const running of yieldingSizes) running.abort();
}

let runningCleanups = 0;

async function withoutSizeMeasurements<T>(run: () => Promise<T>): Promise<T> {
  runningCleanups += 1;
  yieldSizeMeasurements();
  try {
    return await run();
  } finally {
    runningCleanups -= 1;
  }
}

export async function estimateYieldingDiskBytes(
  dirPath: string,
  signal: AbortSignal,
  options: { refresh?: boolean; expectedIdentity?: string; admit?: () => Promise<boolean>; retryInterrupted?: boolean } = {},
): Promise<WorktreeSizeEstimate | null> {
  if (runningCleanups > 0) return null;
  const running = new AbortController();
  yieldingSizes.add(running);
  try {
    return await worktreeSizeQueue.read(
      normalizePathKey(dirPath), dirPath, 'background', undefined, AbortSignal.any([running.signal, signal]),
      options.refresh, options.expectedIdentity, options.admit, options.retryInterrupted,
    );
  } finally {
    yieldingSizes.delete(running);
  }
}

export async function readCandidateWorktreeSize(
  owner: string,
  request: { viewId: string; path: string; refresh?: boolean },
  signal?: AbortSignal,
): Promise<WorktreeSizeEstimate | null> {
  const view = worktreeViewSignal(owner, request.viewId, request.path);
  if (!view) return null;
  const limits = [view, AbortSignal.timeout(CANDIDATE_SIZE_BUDGET_MS), ...(signal ? [signal] : [])];
  return withWorktreeProbeEntry('candidate-size', () =>
    estimateYieldingDiskBytes(request.path, AbortSignal.any(limits), { refresh: request.refresh, retryInterrupted: true }));
}

export function estimateDirectoryDiskBytes(
  dirPath: string,
  mode: WorktreeSizeMode = 'background',
  onPending?: () => void,
  signal?: AbortSignal,
  refresh?: boolean,
  expectedIdentity?: string,
  admit?: () => Promise<boolean>,
): Promise<WorktreeSizeEstimate | null> {
  return worktreeSizeQueue.read(normalizePathKey(dirPath), dirPath, mode, onPending, signal, refresh, expectedIdentity, admit);
}

export function readLastWorktreeSizeEstimate(dirPath: string): WorktreeSizeEstimate | null {
  const key = normalizePathKey(dirPath);
  return preferredEstimate(worktreeSizeQueue.lastEstimate(key), quickSizeQueue.lastEstimate(key));
}

export function invalidateWorktreeSizeCache(dirPath?: string): void {
  for (const queue of [worktreeSizeQueue, quickSizeQueue]) queue.invalidate(dirPath === undefined ? undefined : normalizePathKey(dirPath));
  if (dirPath !== undefined) {
    for (const cache of gitProbeCaches.values()) cache.invalidate(normalizePathKey(dirPath));
  } else {
    for (const cache of gitProbeCaches.values()) cache.invalidate();
    gitProbeCaches.clear();
  }
}

interface WorktreeGitFacts {
  dirtyFiles: number | null;
  merged: boolean;
  unpushedCommits: number;
  idleDays: number;
}

const UNAVAILABLE_GIT_FACTS: WorktreeGitFacts = {
  dirtyFiles: null, merged: false, unpushedCommits: 0, idleDays: 0,
};
const GIT_PROBE_TTL_MS = 20 * 60_000;
const GIT_PROBE_RETRY_MS = 60_000;
const gitProbeCaches = new Map<string, WorktreeProbeCache<WorktreeGitFacts>>();
const repoRetryAt = new Map<string, number>();

class RepoScanCoolingDown extends Error {}

function beginRepoScan(repo: string, deps?: IdleCleanupDeps) {
  const key = JSON.stringify([deps?.probeScope ?? currentOverviewOwnerScopeKey(), normalizePathKey(repo)]);
  const now = deps?.now ?? Date.now;
  const cooling = () => (repoRetryAt.get(key) ?? 0) > now();
  if (cooling()) throw new RepoScanCoolingDown('Worktree scan cooling down after Git timeout');
  const track = (exec: typeof gitExec): typeof gitExec => async (args, cwd, opts) => {
    try {
      return await exec(args, cwd, opts);
    } catch (error) {
      if (isGitTimeoutError(error)) {
        const timestamp = now();
        for (const [scope, until] of repoRetryAt) {
          if (until <= timestamp) repoRetryAt.delete(scope);
        }
        repoRetryAt.set(key, timestamp + GIT_PROBE_RETRY_MS);
      }
      throw error;
    }
  };
  return { track, cooling };
}

const GIT_LINK_WARN_INTERVAL_MS = 10 * 60_000;
const GIT_LINK_ERRNO_CODES = new Set([
  'EACCES', 'EBUSY', 'EIO', 'ELOOP', 'EMFILE', 'ENAMETOOLONG', 'ENFILE', 'ENOMEM', 'ENOTDIR', 'EPERM', 'ESTALE', 'ETIMEDOUT',
]);
const gitLinkWarnedAt = new Map<string, number>();

function warnGitLinkCheckFailed(repo: string, rawCode: unknown, deps?: IdleCleanupDeps): void {
  const code = typeof rawCode === 'string' && GIT_LINK_ERRNO_CODES.has(rawCode) ? rawCode : 'UNKNOWN';
  const key = JSON.stringify([deps?.probeScope ?? currentOverviewOwnerScopeKey(), normalizePathKey(repo), code]);
  const now = (deps?.now ?? Date.now)();
  for (const [scope, at] of gitLinkWarnedAt) {
    if (now < at || now - at >= GIT_LINK_WARN_INTERVAL_MS) gitLinkWarnedAt.delete(scope);
  }
  if (gitLinkWarnedAt.has(key)) return;
  gitLinkWarnedAt.set(key, now);
  log.warn('managed worktree check failed; cleanup refused', { stage: 'git-link-lstat', code });
}

function getGitProbeCache(scope: string, queue = worktreeProbeQueue): WorktreeProbeCache<WorktreeGitFacts> {
  let cache = gitProbeCaches.get(scope);
  if (!cache) {
    cache = new WorktreeProbeCache(queue, facts => facts.dirtyFiles === null ? GIT_PROBE_RETRY_MS : GIT_PROBE_TTL_MS, GIT_PROBE_RETRY_MS);
    gitProbeCaches.set(scope, cache);
    if (gitProbeCaches.size > 4) {
      const oldest = gitProbeCaches.keys().next().value;
      if (oldest !== undefined) {
        gitProbeCaches.get(oldest)?.invalidate();
        gitProbeCaches.delete(oldest);
      }
    }
  }
  return cache;
}

export interface IdleCleanupDeps {
  probeScope?: string;
  probeQueue?: WorktreeProbeQueue;
  gitExec?: typeof gitExec;
  backgroundGitExec?: typeof gitExec;
  realpath?: (p: string) => Promise<string>;
  resolveCheckout?: (p: string, signal?: AbortSignal) => Promise<string | null>;
  resolveMissingCheckout?: (p: string, signal?: AbortSignal) => Promise<string | null>;
  unverifiableCheckout?: (p: string) => string | undefined;
  primaryRepoResolved?: boolean;
  protectUninspectable?: boolean;
  readActiveSessionPaths?: () => Promise<Array<{ path: string; running: boolean }>>;
  loadLiveSessionKeys?: (contextPath?: string) => Promise<LiveSessionPathKeys>;
  listFailedRecyclePaths?: () => Promise<string[]>;
  listKeptRecyclePaths?: () => Promise<string[]>;
  hasKeepSentinel?: (p: string) => boolean;
  hasActiveGitOperation?: (wtPath: string) => Promise<boolean>;
  estimateDiskBytes?: (p: string) => Promise<{ bytes: number; approximate: boolean; measuredAt?: number } | null>;
  now?: () => number;
  readProbeIndexIdentity?: (directory: string) => Promise<string | null>;
  readDefaultRef?: (baseRepo: string, signal?: AbortSignal) => Promise<string | undefined>;
  captureRecoverySnapshot?: (wtPath: string, ref: string) => Promise<void>;
  withLock?: <T>(wtPath: string, fn: () => Promise<T>) => Promise<T>;
  assertWriteAllowed?: () => void;
  withLegacyGuard?: <T>(fn: (isHeld: () => boolean) => Promise<T>) => Promise<T>;
  listKnownBaseRepos?: () => Promise<string[]>;
  isMacOs?: boolean;
  usesMultibox?: boolean;
  readDiskSpace?: (dirPath: string) => Promise<{ freeBytes: number; totalBytes: number } | null>;
  readRuntimeLeasePaths?: () => Promise<ReadonlySet<string> | null>;
  readRunningSessionPaths?: () => Promise<readonly string[] | null>;
  verifyFailedRecycleResidual?: (
    worktreePath: string,
    physicalRepo: string,
    preloadedRecord?: WorktreeRecycleRecord | null,
  ) => Promise<ResidualRecoveryCheck>;
}

async function readMainWorktreeBranches(baseRepo: string): Promise<Pick<WorktreeCleanupCandidatesResponse, 'mainBranch' | 'defaultBranch'>> {
  const gitDir = path.join(baseRepo, '.git');
  if (!(await fs.lstat(gitDir, { bigint: true }).catch(() => null))?.isDirectory()) return {};
  const realGitDir = await fs.realpath(gitDir).catch(() => null);
  if (!realGitDir) return {};
  const readRef = (file: string, limit = 4096) => readBoundedFileNoFollow(path.join(realGitDir, file), limit, {
    containWithin: realGitDir, nonBlocking: true,
  }).then(bytes => bytes?.toString('utf8').trim()).catch(() => undefined);
  const [head, origin] = await Promise.all([readRef('HEAD'), readRef('refs/remotes/origin/HEAD')]);
  const mainBranch = head && parseHeadContent(head)?.branch;
  if (!mainBranch) return {};
  const remoteDefault = /^ref: refs\/remotes\/origin\/([\w./-]+)$/.exec(origin ?? '')?.[1];
  const defaults = [remoteDefault, 'main', 'master'].filter((branch): branch is string =>
    Boolean(branch && branch.split('/').every(segment => segment && !segment.startsWith('.') && !segment.endsWith('.lock'))));
  let packed: Promise<string | undefined> | undefined;
  for (const branch of defaults) {
    const ref = 'refs/heads/' + branch;
    if (branch === mainBranch || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(await readRef(ref) ?? '')) {
      return { mainBranch, defaultBranch: branch };
    }
    packed ??= readRef('packed-refs', 64 * 1024);
    if ((await packed)?.split(/\r?\n/).some(line => line.split(' ')[1] === ref)) {
      return { mainBranch, defaultBranch: branch };
    }
  }
  return { mainBranch };
}

export async function readWorktreeDiskSnapshot(baseRepo: string, includeSpace = true): Promise<WorktreeCleanupCandidatesResponse> {
  const [space, branches] = await Promise.all([
    includeSpace ? readVolumeDiskSpace(baseRepo) : null,
    includeSpace ? readMainWorktreeBranches(baseRepo) : {},
  ]);
  return {
    baseRepo, items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin',
    ...branches,
    ...(space ? { diskFreeBytes: space.freeBytes, diskTotalBytes: space.totalBytes } : {}),
  };
}

export async function readVolumeDiskSpace(
  dirPath: string,
  options?: {
    platform?: NodeJS.Platform;
    readImportantCapacity?: (path: string) => number | null;
  },
): Promise<{ freeBytes: number; totalBytes: number } | null> {
  const statfsFn = (fs as { statfs?: typeof nodeFs.statfs }).statfs;
  if (typeof statfsFn !== 'function') return null;
  try {
    const stats = await statfsFn(dirPath, { bigint: true });
    const bsize = BigInt(stats.bsize);
    const total = bsize * BigInt(stats.blocks);
    const fallbackFree = bsize * BigInt(stats.bavail);
    if (total <= 0n || fallbackFree < 0n) return null;
    const platform = options?.platform ?? process.platform;
    let free = fallbackFree;
    if (platform === 'darwin') {
      const readImportantCapacity = options?.readImportantCapacity ?? readMacImportantCapacity;
      let importantCapacity: number | null = null;
      try {
        importantCapacity = readImportantCapacity(dirPath);
      } catch {
        importantCapacity = null;
      }
      if (importantCapacity !== null && Number.isFinite(importantCapacity) && importantCapacity >= 0) {
        const important = BigInt(Math.min(Math.floor(importantCapacity), Number.MAX_SAFE_INTEGER));
        free = important > total ? total : important;
      }
    }
    if (free < 0n) return null;
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    return {
      freeBytes: Number(free > maxSafe ? maxSafe : free),
      totalBytes: Number(total > maxSafe ? maxSafe : total),
    };
  } catch {
    return null;
  }
}

async function readDefaultLocalWorktreeReferences(
  contextPath?: string,
): Promise<readonly LocalWorktreeReference[] | null> {
  try {
    const db = getDbClient();
    if (!db.readLocalWorktreeReferences) return null;
    return await db.readLocalWorktreeReferences();
  } catch (err) {
    const suffix = contextPath ? ` for ${contextPath}` : '';
    log.warn(
      `failed to read local worktree references${suffix}; preserving all worktrees`,
      { error: err instanceof Error ? err.message : String(err) },
    );
    return null;
  }
}

async function readDefaultRecycleRecords(): Promise<readonly WorktreeRecycleRecord[]> {
  try {
    return await listRecycleRecords();
  } catch {
    return [];
  }
}

async function resolveFallbackDefaultRef(
  exec: typeof gitExec,
  physicalRepo: string,
  readDefaultRef?: (repo: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (readDefaultRef) {
    const injectedRef = await readDefaultRef(physicalRepo).catch(() => undefined);
    if (injectedRef) return injectedRef;
  } else {
    let symbolic: string | undefined;
    try {
      symbolic = (
        await exec(['symbolic-ref', 'refs/remotes/origin/HEAD'], physicalRepo, GIT_READ_OPTS)
      ).stdout.trim();
    } catch {
      symbolic = undefined;
    }
    for (const ref of [symbolic, 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
      if (!ref?.startsWith('refs/remotes/origin/')) continue;
      try {
        await exec(['rev-parse', '--verify', `${ref}^{commit}`], physicalRepo, GIT_READ_OPTS);
        return ref;
      } catch {
      }
    }
  }
  for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
    try {
      await exec(['rev-parse', '--verify', `${candidate}^{commit}`], physicalRepo, GIT_READ_OPTS);
      return candidate;
    } catch {
    }
  }
  return undefined;
}

async function readWorktreeStatMtimeMs(wtPath: string): Promise<number> {
  let latestMs = 0;
  try {
    const stat = await fs.lstat(wtPath, { bigint: true });
    latestMs = Math.max(latestMs, Number(stat.mtimeMs));
  } catch {
  }
  try {
    const gitLinkStat = await fs.lstat(path.join(wtPath, '.git'), { bigint: true });
    latestMs = Math.max(latestMs, Number(gitLinkStat.mtimeMs));
  } catch {
  }
  return latestMs;
}

export async function hasIdleWorktreeHistory(worktreePath: string, days: number, now: number): Promise<boolean> {
  const lastTouched = await readWorktreeStatMtimeMs(worktreePath);
  if (!lastTouched || now - lastTouched < days * MS_PER_DAY) return false;
  return await computeIdleDays(worktreePath, gitExec, now, lastTouched) >= days;
}

async function computeIdleDays(
  wtPath: string,
  exec: typeof gitExec,
  nowMs: number,
  precomputedStatMtimeMs?: number,
): Promise<number> {
  let latestMs = precomputedStatMtimeMs ?? (await readWorktreeStatMtimeMs(wtPath));
  try {
    const { stdout } = await exec(['log', '-1', '--format=%ct'], wtPath, GIT_READ_OPTS);
    const sec = Number(stdout.trim());
    if (Number.isFinite(sec) && sec > 0) {
      latestMs = Math.max(latestMs, sec * 1000);
    }
  } catch {
  }
  try {
    const { stdout } = await exec(
      ['reflog', 'show', '-1', '--date=unix', '--format=%gd', 'HEAD'],
      wtPath,
      GIT_READ_OPTS,
    );
    const seconds = Number(/^HEAD@\{([0-9]+)\}$/.exec(stdout.trim())?.[1]);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) return 0;
    latestMs = Math.max(latestMs, seconds * 1000);
  } catch {
    return 0;
  }
  return Math.max(0, Math.floor((nowMs - latestMs) / MS_PER_DAY));
}

async function readCleanupDirtyFiles(
  worktreePath: string,
  exec: typeof gitExec,
  checkActiveGitOp: (worktreePath: string) => Promise<boolean>,
  managed: boolean,
  protectUninspectable = false,
  probeCircuit?: GitProbeCircuit,
): Promise<number | null> {
  const inspect = async (): Promise<number> => {
    const statusRes = await exec(
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'],
      worktreePath,
      GIT_LISTING_READ_OPTS,
    );
    const count = countPorcelainEntries(statusRes.stdout);
    if (count > 0) return count;
    if (await checkActiveGitOp(worktreePath)) return 1;
    if (managed && await hasTrackedPathsMaskedByIndex(worktreePath, {
      ...GIT_LISTING_READ_OPTS, repairSafeDirectory: false,
    }, exec)) return 1;
    return 0;
  };
  try {
    if (!probeCircuit) return await inspect();
    const outcome = await probeCircuit.run('status', inspect);
    if (outcome.skipped) return protectUninspectable ? null : 1;
    return outcome.value;
  } catch {
    return protectUninspectable ? null : 1;
  }
}

interface SharedCleanupSnapshot {
  activeResolved: Array<{ key: string; running: boolean }>;
  liveSessionKeys: LiveSessionPathKeys | undefined;
  runningPathKeys: ReadonlySet<string> | null;
  runtimeLeaseKeys: ReadonlySet<string> | null;
  activeReadFailed: boolean;
  failedKeySet: ReadonlySet<string>;
  failedRecordsByKey: ReadonlyMap<string, WorktreeRecycleRecord>;
  keptKeySet: ReadonlySet<string>;
}

function matchesPathKeySet(entryKey: string, keys: ReadonlySet<string>): boolean {
  if (keys.has(entryKey)) return true;
  const prefix = `${entryKey}${path.sep}`;
  for (const key of keys) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

interface InspectCandidatesOptions {
  targetKey?: string;
  outMissingGitLinkKeys?: Set<string>;
  sharedSnapshot?: SharedCleanupSnapshot;
  gitExecOverride?: typeof gitExec;
  probeConcurrency?: number;
  skipProtectedDiskSize?: boolean;
  skipAllDiskSize?: boolean;
  sizeMode?: WorktreeListingSizeMode;
  includeSizeTimestamp?: boolean;
  sizesStale?: boolean;
  demand?: AbortSignal;
  requestedRepo?: string;
  page?: WorktreeStoragePageRequest;
  skipCautionDetails?: boolean;
  autoCleanupMinIdleDays?: number;
}

export async function listWorktreeCleanupCandidates(
  baseRepo: string,
  deps?: IdleCleanupDeps,
  sizing?: Pick<InspectCandidatesOptions, 'sizeMode' | 'includeSizeTimestamp' | 'sizesStale' | 'demand' | 'skipCautionDetails' | 'page'>,
): Promise<WorktreeCleanupCandidatesResponse> {
  if (sizing?.demand?.aborted) return readWorktreeDiskSnapshot(baseRepo, false);
  const exec = deps?.gitExec ?? gitExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const requestExec: typeof gitExec = sizing?.demand
    ? (args, cwd, opts) => exec(args, cwd, { ...opts, signal: sizing.demand })
    : exec;
  const physicalRepo = deps?.primaryRepoResolved
    ? baseRepo
    : await resolveMainRepoRoot(baseRepo, requestExec, realpathFn, { requireGitRepo: true, deps });
  if (!physicalRepo) {
    return {
      baseRepo,
      items: [],
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
    };
  }
  return withWorktreeProbeEntry('candidates', async () => {
    if (!sizing?.demand) return inspectCleanupCandidates(physicalRepo, deps, sizing);
    const key = JSON.stringify([deps?.probeScope ?? currentOverviewOwnerScopeKey(), physicalRepo,
      sizing.includeSizeTimestamp, sizing.skipCautionDetails, sizing.sizeMode, sizing.sizesStale, sizing.page]);
    return await shareWorktreeProbeScan(key, sizing.demand, demand =>
      inspectCleanupCandidates(physicalRepo, deps, { ...sizing, demand }))
      ?? readWorktreeDiskSnapshot(baseRepo, false);
  });
}

async function resolveSnapshotSets(
  deps: IdleCleanupDeps | undefined,
  realpathFn: (p: string) => Promise<string>,
  activeEntriesRaw: Array<{ path: string; running: boolean }>,
  liveSessionKeys: LiveSessionPathKeys | undefined,
  failedPathsRaw: string[],
  keptPathsRaw: string[],
  extra?: {
    activeReadFailed?: boolean;
    runningPathsRaw?: readonly string[] | null;
    runtimeLeasePathsRaw?: ReadonlySet<string> | null;
    failedRecords?: readonly WorktreeRecycleRecord[];
    signal?: AbortSignal;
  },
): Promise<SharedCleanupSnapshot> {
  const resolveKey = async (p: string): Promise<string> => {
    if (extra?.signal?.aborted) return normalizePathKey(p);
    if (deps?.realpath) return normalizePathKey(await safeRealpath(p, realpathFn));
    return physicalWorktreeKey(p).catch(() => normalizePathKey(p));
  };
  const failedRecordsRaw = extra?.failedRecords ?? [];
  const [activeResolved, failedKeys, keptKeys, runningKeys, runtimeLeaseKeys, failedRecordEntries] = await Promise.all([
    mapBounded(activeEntriesRaw, 16, async (entry) => ({
      key: await resolveKey(entry.path),
      running: entry.running,
    })),
    mapBounded(failedPathsRaw, 16, resolveKey),
    mapBounded(keptPathsRaw, 16, resolveKey),
    extra?.runningPathsRaw === null
      ? Promise.resolve(null)
      : mapBounded(extra?.runningPathsRaw ?? [], 16, resolveKey).then((keys) => new Set(keys)),
    extra?.runtimeLeasePathsRaw === null
      ? Promise.resolve(null)
      : mapBounded([...(extra?.runtimeLeasePathsRaw ?? [])], 16, resolveKey).then((keys) => new Set(keys)),
    mapBounded(failedRecordsRaw, 16, async (record) => [await resolveKey(record.meta.path), record] as const),
  ]);
  return {
    activeResolved,
    liveSessionKeys,
    runningPathKeys: runningKeys,
    runtimeLeaseKeys,
    activeReadFailed: extra?.activeReadFailed === true,
    failedKeySet: new Set(failedKeys),
    failedRecordsByKey: new Map(failedRecordEntries),
    keptKeySet: new Set(keptKeys),
  };
}

async function inspectCleanupCandidates(
  physicalRepo: string,
  deps?: IdleCleanupDeps,
  options?: InspectCandidatesOptions,
): Promise<WorktreeCleanupCandidatesResponse> {
  const targetKey = options?.targetKey;
  const demand = options?.demand;
  if (demand) yieldSizeMeasurements();
  const rawExec = options?.gitExecOverride ?? (demand ? deps?.backgroundGitExec : undefined) ?? deps?.gitExec ?? gitExec;
  const scan = targetKey === undefined ? beginRepoScan(physicalRepo, deps) : undefined;
  const scanExec = scan ? scan.track(rawExec) : rawExec;
  const exec: typeof gitExec = demand ? (args, cwd, opts) => {
    demand.throwIfAborted();
    return scanExec(args, cwd, { ...opts, signal: opts?.signal ? AbortSignal.any([opts.signal, demand]) : demand });
  } : scanExec;
  const probeCircuit = scan ? createGitProbeCircuit() : undefined;
  const probeBaseExec = scan
    ? scan.track(deps?.backgroundGitExec ?? (demand ? deps?.gitExec ?? gitExec : rawExec))
    : rawExec;
  const probeExec = probeCircuit ? probeCircuit.guard(probeBaseExec) : probeBaseExec;
  const historyExec = probeCircuit ? probeCircuit.track(probeBaseExec) : probeBaseExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const checkKeep = deps?.hasKeepSentinel ?? hasKeepSentinel;
  const checkActiveGitOp =
    deps?.hasActiveGitOperation ??
    (deps?.gitExec
      ? async () => false
      : (wtPath: string) =>
          hasActiveGitOperation(
            wtPath,
            { timeoutMs: GIT_READ_OPTS.timeoutMs, repairSafeDirectory: false, avoidMacGitInstallPrompt: true },
            probeExec,
          ));
  let probesPending = false;
  const onPending = () => { probesPending = true; };
  const estimateDisk = (directory: string, cacheOnly = false) => {
    const cooling = scan?.cooling();
    if (deps?.estimateDiskBytes) return cooling ? null : deps.estimateDiskBytes(directory);
    return estimateListingDiskBytes(directory,
      cooling || cacheOnly || options?.sizeMode === 'deferred' ? 'cache-only' : options?.sizeMode, onPending, demand, !cooling && !cacheOnly && options?.page?.forceRefresh);
  };
  const readIndexIdentity = deps?.readProbeIndexIdentity ?? (deps?.gitExec ? undefined : async (directory: string) => {
    const gitDir = await resolveWorktreeGitDirFast(directory);
    const index = gitDir ? await fs.lstat(path.join(gitDir, 'index'), { bigint: true }).catch(() => null) : null;
    return index ? `${index.mtimeNs}:${index.size}` : null;
  });
  const gitCache = targetKey === undefined && (deps?.probeScope !== undefined || !deps?.gitExec)
    ? getGitProbeCache(`${deps?.probeScope ?? currentOverviewOwnerScopeKey()}${demand ? ':view' : ''}`, deps?.probeQueue)
    : undefined;
  const nowMs = deps?.now?.() ?? Date.now();
  const probeConcurrency = options?.probeConcurrency ?? PROBE_CONCURRENCY;
  const autoCleanupMinIdleDays = options?.autoCleanupMinIdleDays;
  const skipCautionDetails = options?.skipCautionDetails === true;
  const skipProtectedDiskSize = options?.skipProtectedDiskSize === true;
  const skipAllDiskSize = options?.skipAllDiskSize === true;

  const repoRootKey = normalizePathKey(physicalRepo);

  let worktreesRes: { stdout: string };
  let snapshot: SharedCleanupSnapshot;
  if (options?.sharedSnapshot) {
    worktreesRes = await exec(['worktree', 'list', '--porcelain', '-z'], physicalRepo, GIT_READ_OPTS);
    snapshot = options.sharedSnapshot;
  } else {
    const needsLiveKeysViaDefaultLoader = !deps?.loadLiveSessionKeys && !deps?.readActiveSessionPaths;
    const needsDefaultRefs = !deps?.readActiveSessionPaths || needsLiveKeysViaDefaultLoader;
    const needsDefaultRecords = !deps?.listFailedRecyclePaths || !deps?.listKeptRecyclePaths;
    const [wtRes, defaultRefs, defaultRecords] = await Promise.all([
      exec(['worktree', 'list', '--porcelain', '-z'], physicalRepo, GIT_READ_OPTS),
      needsDefaultRefs
        ? readDefaultLocalWorktreeReferences(physicalRepo)
        : Promise.resolve([] as readonly LocalWorktreeReference[]),
      needsDefaultRecords
        ? readDefaultRecycleRecords()
        : Promise.resolve([] as readonly WorktreeRecycleRecord[]),
    ]);
    const [activeEntriesResult, liveSessionKeys, runningPathsRaw, runtimeLeasePathsRaw, failedPathsRaw, keptPathsRaw] =
      await Promise.all([
        deps?.readActiveSessionPaths
          ? deps
              .readActiveSessionPaths()
              .then((entries) => ({ entries, failed: false }))
              .catch(() => ({ entries: [] as Array<{ path: string; running: boolean }>, failed: true }))
          : Promise.resolve({
              entries: extractActiveSessionPaths(defaultRefs ?? []),
              failed: defaultRefs === null,
            }),
        deps?.loadLiveSessionKeys
          ? deps.loadLiveSessionKeys(physicalRepo).catch(() => null)
          : needsLiveKeysViaDefaultLoader
            ? loadLiveSessionPathKeys({ contextPath: physicalRepo, preloadedReferences: defaultRefs })
            : Promise.resolve(undefined),
        deps?.readRunningSessionPaths
          ? deps.readRunningSessionPaths().catch(() => null)
          : Promise.resolve([] as readonly string[]),
        deps?.readRuntimeLeasePaths
          ? deps.readRuntimeLeasePaths().catch(() => null)
          : needsLiveKeysViaDefaultLoader
            ? readWorktreeRuntimePaths().catch(() => null)
            : Promise.resolve(new Set<string>()),
        deps?.listFailedRecyclePaths
          ? deps.listFailedRecyclePaths()
          : Promise.resolve(extractFailedRecyclePaths(defaultRecords)),
        deps?.listKeptRecyclePaths
          ? deps.listKeptRecyclePaths()
          : Promise.resolve(extractKeptRecyclePaths(defaultRecords)),
      ]);
    worktreesRes = wtRes;
    snapshot = await resolveSnapshotSets(
      deps,
      realpathFn,
      activeEntriesResult.entries,
      liveSessionKeys,
      failedPathsRaw,
      keptPathsRaw,
      {
        activeReadFailed: activeEntriesResult.failed,
        runningPathsRaw,
        runtimeLeasePathsRaw,
        failedRecords: deps?.listFailedRecyclePaths ? [] : extractFailedRecycleRecords(defaultRecords),
        signal: demand,
      },
    );
  }

  const parsed = parsePorcelainWorktrees(worktreesRes.stdout, repoRootKey);
  const deduped: Array<{
    physical: string;
    registrationPath: string;
    key: string;
    branch?: string;
    head?: string;
    locked: boolean;
    prunable: boolean;
    missing: boolean;
    unverifiable: boolean;
  }> = [];
  const seenKeys = new Set<string>([repoRootKey]);
  const cursorScope = JSON.stringify([deps?.probeScope ?? currentOverviewOwnerScopeKey(), repoRootKey]);
  const after = readWorktreeStorageCursor(cursorScope, options?.page?.cursor);
  const priority = options?.page?.currentPath;
  const current = priority ? parsed.find(item => normalizePathKey(item.path) === normalizePathKey(priority)) : undefined;
  const from = after ? parsed.findIndex(item => item.path === after) + 1 : 0;
  const remainingPaths = parsed.slice(from).filter(item => item !== current);
  const sample = demand && current ? [current, ...remainingPaths] : remainingPaths;
  let nextCursor: string | undefined;
  let lastAdmitted: string | undefined;
  const unvisited = new Set<string>();
  let queueDeferred = false;
  for (const item of sample) {
    if (demand && deduped.length >= STORAGE_CHECKOUT_SAMPLE) {
      if (lastAdmitted) nextCursor = writeWorktreeStorageCursor(cursorScope, lastAdmitted);
      break;
    }
    if (demand?.aborted) break;
    const checkout = deps?.resolveCheckout
      ? await deps.resolveCheckout(item.path, demand) : await safeRealpath(item.path, realpathFn);
    const unverifiable = checkout ? undefined : deps?.unverifiableCheckout?.(item.path);
    const physical = checkout ?? unverifiable ?? await deps?.resolveMissingCheckout?.(item.path, demand);
    if (!physical) continue;
    const key = normalizePathKey(physical);
    if (targetKey !== undefined && key !== targetKey) continue;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (item !== current) lastAdmitted = item.path;
    deduped.push({
      physical,
      registrationPath: item.path,
      key,
      branch: item.branch,
      head: item.head,
      locked: item.locked === true,
      prunable: item.prunable === true,
      missing: checkout === null && unverifiable === undefined,
      unverifiable: unverifiable !== undefined,
    });
    if (targetKey !== undefined) break;
  }

  const {
    activeResolved,
    liveSessionKeys,
    runningPathKeys,
    runtimeLeaseKeys,
    activeReadFailed,
    failedKeySet,
    failedRecordsByKey,
    keptKeySet,
  } = snapshot;
  const runtimeCheckUnavailable =
    activeReadFailed ||
    liveSessionKeys === null ||
    runningPathKeys === null ||
    runtimeLeaseKeys === null;

  let defaultRefPromise: Promise<string | undefined> | null = null;
  const getDefaultRef = (): Promise<string | undefined> => {
    const readDefaultRef = deps?.readDefaultRef;
    defaultRefPromise ??= resolveFallbackDefaultRef(exec, physicalRepo, readDefaultRef && (repo => readDefaultRef(repo, demand)));
    return defaultRefPromise;
  };

  if (demand && !demand.aborted && deduped.length) await getDefaultRef().catch(() => undefined);

  let sizeMeasuredAt: number | undefined;
  let measuredCount = 0;
  let remaining = options?.skipCautionDetails ? STORAGE_OVERVIEW_PROBE_CANDIDATES : STORAGE_PROBE_CANDIDATES;
  const markUnvisited = (entry: (typeof deduped)[number]) => {
    if (entry.registrationPath !== current?.path) unvisited.add(entry.registrationPath);
  };
  const unfinishedCandidate = (entry: (typeof deduped)[number]): WorktreeCleanupCandidate => {
    markUnvisited(entry);
    if (demand?.reason?.name === 'TimeoutError') queueDeferred = true;
    return {
      path: entry.physical,
      name: entry.branch ?? path.basename(entry.physical),
      ...(entry.branch ? { branch: entry.branch } : {}),
      managed: isDirectManagedWorktreeChild(physicalRepo, entry.physical),
      category: 'caution',
      dirtyFiles: 0,
      unpushedCommits: 0,
      merged: false,
      hasKeepSentinel: false,
      failedRecycle: false,
      idleDays: 0,
      unchecked: true,
    };
  };
  const inspectCandidate = async (
    entry: (typeof deduped)[number],
    reserveProbe?: (check: () => boolean) => Promise<boolean>,
  ): Promise<WorktreeCleanupCandidate> => {
    let dirExists = false;
    let dirMissing = entry.missing;
    let isSymlink = false;
    let identity: string | undefined;
    if (!dirMissing) {
      try {
        const st = await fs.lstat(entry.physical, { bigint: true });
        isSymlink = st.isSymbolicLink();
        dirExists = st.isDirectory() && !isSymlink;
        if (dirExists) identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
      } catch (error) {
        dirMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
    }

    if (demand?.aborted) return unfinishedCandidate(entry);
    const managed = !isSymlink && isDirectManagedWorktreeChild(physicalRepo, entry.physical);
    const keepSentinel = (dirExists && checkKeep(entry.physical)) || keptKeySet.has(entry.key);
    const matchingActive = activeResolved.filter(
      (a) => a.key === entry.key || a.key.startsWith(`${entry.key}${path.sep}`),
    );
    const hasRuntimeLease = runtimeLeaseKeys !== null && matchesPathKeySet(entry.key, runtimeLeaseKeys);
    const hasLiveRunningSession = runningPathKeys !== null && matchesPathKeySet(entry.key, runningPathKeys);
    const hasRunningSession =
      matchingActive.some((a) => a.running) || hasLiveRunningSession || hasRuntimeLease;
    const referencedByLiveAuthority =
      liveSessionKeys !== undefined
        ? hasLiveSessionReference({ path: entry.physical }, liveSessionKeys)
        : false;
    const hasActiveSession = matchingActive.length > 0 || referencedByLiveAuthority;
    const failedRecycle = failedKeySet.has(entry.key);

    const protectedReason: WorktreeCleanupCandidate['protectedReason'] = hasRunningSession
      ? 'running-session'
      : runtimeCheckUnavailable
        ? 'check-unavailable'
        : hasActiveSession
          ? 'active-session'
          : entry.locked
            ? 'locked'
            : keepSentinel
              ? 'keep-sentinel'
              : undefined;
    const isProtected = protectedReason !== undefined;

    const buildCandidate = (fields: {
      category: WorktreeCleanupCandidate['category'];
      sizeEst: { bytes: number; approximate: boolean; measuredAt?: number } | null;
      dirtyFiles?: number;
      unpushedCommits?: number;
      merged?: boolean;
      idleDays?: number;
      protectedReason?: WorktreeCleanupCandidate['protectedReason'];
      unchecked?: boolean;
    }): WorktreeCleanupCandidate => {
      if (demand?.aborted) return unfinishedCandidate(entry);
      if (fields.sizeEst?.measuredAt !== undefined) {
        sizeMeasuredAt = Math.min(sizeMeasuredAt ?? Infinity, fields.sizeEst.measuredAt);
        measuredCount += 1;
      }
      return {
        path: entry.physical,
        name: entry.branch ?? path.basename(entry.physical),
        ...(entry.branch ? { branch: entry.branch } : {}),
        managed,
        category: fields.category,
        ...(fields.sizeEst ? { sizeBytes: fields.sizeEst.bytes, sizeApproximate: fields.sizeEst.approximate } : {}),
        ...(options?.includeSizeTimestamp && fields.sizeEst?.measuredAt !== undefined ? { sizeMeasuredAt: fields.sizeEst.measuredAt } : {}),
        dirtyFiles: fields.dirtyFiles ?? 0,
        unpushedCommits: fields.unpushedCommits ?? 0,
        merged: fields.merged ?? false,
        hasKeepSentinel: keepSentinel,
        failedRecycle: !fields.unchecked && failedRecycle,
        ...(fields.unchecked && (options?.includeSizeTimestamp || demand) ? { unchecked: true } : {}),
        idleDays: fields.idleDays ?? 0,
        ...(fields.protectedReason ? { protectedReason: fields.protectedReason } : {}),
      };
    };

    const untrustedGitLink = managed && dirExists && await fs.lstat(path.join(entry.physical, '.git'), { bigint: true })
      .then(stat => stat.isSymbolicLink(), (error: NodeJS.ErrnoException | null) => {
        if (error?.code === 'ENOENT') return false;
        if (!hasRunningSession) warnGitLinkCheckFailed(physicalRepo, error?.code, deps);
        return true;
      });
    if (untrustedGitLink && !hasRunningSession) {
      return buildCandidate({ category: 'protected', sizeEst: null, protectedReason: 'check-unavailable', unchecked: !!demand });
    }

    if (isProtected) {
      const sizeEst =
        targetKey !== undefined || skipAllDiskSize || skipProtectedDiskSize
          ? null
          : dirExists
            ? await estimateDisk(entry.physical, true)
            : { bytes: 0, approximate: false };
      return buildCandidate({
        category: 'protected', sizeEst, protectedReason,
        unchecked: !!demand && entry.unverifiable && !hasRunningSession && (keepSentinel || !hasActiveSession),
      });
    }
    if (entry.unverifiable) {
      return buildCandidate({ category: 'protected', sizeEst: null, protectedReason: 'check-unavailable', unchecked: !!demand });
    }

    if (!managed && (skipCautionDetails || autoCleanupMinIdleDays !== undefined)) {
      const sizeEst =
        targetKey !== undefined || skipAllDiskSize
          ? null
          : dirExists
            ? await estimateDisk(entry.physical, demand !== undefined)
            : { bytes: 0, approximate: false };
      return buildCandidate({ category: 'caution', sizeEst, unchecked: demand !== undefined });
    }

    const missingGitLink = Boolean(
      dirExists && (entry.prunable || (!deps?.gitExec && !(await hasOwnGitLink(entry.physical)))),
    );
    if (demand?.aborted) return unfinishedCandidate(entry);
    if (missingGitLink) {
      options?.outMissingGitLinkKeys?.add(entry.key);
    }

    const deferSize = options?.sizeMode === 'deferred' || (!managed && demand !== undefined);
    const forceCheck = options?.page?.forceRefresh === true || (!demand && (options?.sizeMode === 'manual' || options?.sizesStale === true));
    const deferProbe = () => {
      if (!demand) return;
      queueDeferred = true;
      markUnvisited(entry);
    };
    const admit = (newWork: boolean, needsInspection = newWork) => {
      if (options?.sizeMode === 'cache-only' || demand?.aborted || (demand && newWork && remaining <= 0)) {
        if (demand && needsInspection) {
          if (demand.reason?.name === 'TimeoutError') deferProbe();
          else markUnvisited(entry);
        }
        return false;
      }
      if (demand && newWork) remaining -= 1;
      return true;
    };
    if (gitCache && identity && !missingGitLink) {
      const indexIdentity = demand ? await readIndexIdentity?.(entry.physical).catch(() => null) : null;
      if (demand?.aborted) return unfinishedCandidate(entry);
      const gitIdentity = demand ? JSON.stringify([identity, entry.head, entry.branch, indexIdentity]) : identity;
      const forceGitCheck = forceCheck && gitCache.peek(entry.key, gitIdentity)?.dirtyFiles !== null;
      const wantsProbe = (refresh = false) => gitCache.wouldSchedule(entry.key, gitIdentity, refresh && forceGitCheck)
        || (!skipAllDiskSize && !deferSize && !deps?.estimateDiskBytes && listingSizeNeeds('wouldSchedule', entry.key, identity, refresh));
      const reserve = () => admit(wantsProbe(forceCheck), wantsProbe());
      const cacheOnly = !(reserveProbe ? await reserveProbe(reserve) : reserve());
      if (demand?.aborted) return unfinishedCandidate(entry);
      if (autoCleanupMinIdleDays !== undefined) {
        const statMtimeMs = await readWorktreeStatMtimeMs(entry.physical);
        if (statMtimeMs > 0 && Math.floor((nowMs - statMtimeMs) / MS_PER_DAY) < autoCleanupMinIdleDays) {
          return buildCandidate({ category: 'caution', sizeEst: null });
        }
      }
      const facts = await gitCache.read(entry.key, gitIdentity, async (probeSignal, _hasAdmission, markStarted) => {
        const sameDirectory = async () => {
          const stat = await fs.lstat(entry.physical, { bigint: true });
          return stat.isDirectory() && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` === identity;
        };
        if (!(await sameDirectory()) || probeSignal.aborted || probeCircuit?.trySkip()) return;
        markStarted();
        const dirtyFiles = await readCleanupDirtyFiles(entry.physical, probeExec, checkActiveGitOp, managed, true, probeCircuit);
        if (dirtyFiles === null) return UNAVAILABLE_GIT_FACTS;
        const { merged, unpushedCommits } = await inspectMergeAndUnpushed(entry.physical, historyExec, await getDefaultRef());
        const idleDays = await computeIdleDays(entry.physical, historyExec, deps?.now?.() ?? Date.now());
        if (!(await sameDirectory())) return null;
        if (probeCircuit?.tripped) return UNAVAILABLE_GIT_FACTS;
        return { dirtyFiles, merged, unpushedCommits, idleDays };
      }, { refresh: !cacheOnly && forceGitCheck, wait: autoCleanupMinIdleDays !== undefined || demand !== undefined, cacheOnly, onPending, signal: demand, freshOnly: demand !== undefined });
      if (demand?.aborted) return unfinishedCandidate(entry);
      const sizeEst = skipAllDiskSize ? null : await estimateDisk(entry.physical, cacheOnly || deferSize);
      if (!cacheOnly && (
        (!facts && gitCache.needsProbe(entry.key, gitIdentity))
        || (!sizeEst && !skipAllDiskSize && !deferSize && !deps?.estimateDiskBytes && listingSizeNeeds('needsProbe', entry.key, identity))
      )) deferProbe();
      const safe = facts && managed && facts.dirtyFiles === 0 && (facts.merged || facts.unpushedCommits === 0)
        && (autoCleanupMinIdleDays === undefined || facts.idleDays >= autoCleanupMinIdleDays);
      if ((!facts || facts.dirtyFiles === null) && (demand || deps?.protectUninspectable)) {
        return facts?.dirtyFiles === null || probeCircuit?.tripped || !demand
          ? buildCandidate({ category: 'protected', sizeEst, protectedReason: 'check-unavailable', unchecked: !!demand })
          : buildCandidate({ category: 'caution', sizeEst, unchecked: true });
      }
      return buildCandidate({
        ...facts, dirtyFiles: facts?.dirtyFiles ?? (facts ? 1 : 0),
        ...(demand && !facts ? { unchecked: true } : {}),
        category: safe ? 'safe' : 'caution', sizeEst,
      });
    }

    if (demand || options?.sizeMode === 'cache-only') {
      const inspectResidual = demand && dirExists && managed && failedRecycle && missingGitLink
        && options?.page?.forceRefresh && await reserveProbe?.(() => admit(true));
      if (demand?.aborted) return unfinishedCandidate(entry);
      const sizeEst = dirExists && !skipAllDiskSize ? await estimateDisk(entry.physical, true) : null;
      if (demand?.aborted) return unfinishedCandidate(entry);
      if (!inspectResidual) return buildCandidate({ category: 'caution', sizeEst, unchecked: true });
      let started = false;
      const covered = await (deps?.probeQueue ?? worktreeProbeQueue).enqueue(async () => {
        if (demand.aborted) return null;
        started = true;
        const verify = deps?.verifyFailedRecycleResidual;
        return verify ? (await verify(entry.physical, physicalRepo, failedRecordsByKey.get(entry.key))).covered
          : (await verifyFailedRecycleResidual(entry.physical, physicalRepo, failedRecordsByKey.get(entry.key), fs, demand)).covered;
      }, demand);
      if (covered === null && !started) deferProbe();
      return buildCandidate({ category: covered ? 'safe' : 'caution', sizeEst, unchecked: covered === null || demand.aborted });
    }

    if (autoCleanupMinIdleDays !== undefined) {
      if (!dirExists || missingGitLink) {
        return buildCandidate({ category: 'caution', sizeEst: null });
      }
      const statMtimeMs = await readWorktreeStatMtimeMs(entry.physical);
      const statIdleDays = statMtimeMs > 0
        ? Math.max(0, Math.floor((nowMs - statMtimeMs) / MS_PER_DAY))
        : Number.POSITIVE_INFINITY;
      if (statIdleDays < autoCleanupMinIdleDays) {
        return buildCandidate({ category: 'caution', sizeEst: null, idleDays: statIdleDays });
      }
      if (probeCircuit?.trySkip()) {
        return buildCandidate({ category: 'caution', sizeEst: null, dirtyFiles: 1 });
      }
      const idleDays = await computeIdleDays(entry.physical, historyExec, nowMs, statMtimeMs);
      if (idleDays < autoCleanupMinIdleDays) {
        return buildCandidate({ category: 'caution', sizeEst: null, idleDays });
      }
      const dirtyFiles = await readCleanupDirtyFiles(
        entry.physical,
        probeExec,
        checkActiveGitOp,
        managed,
        false,
        probeCircuit,
      );
      if (dirtyFiles === null || dirtyFiles > 0) {
        return buildCandidate({ category: 'caution', sizeEst: null, dirtyFiles: dirtyFiles ?? 0, idleDays });
      }
      const { merged, unpushedCommits } = await inspectMergeAndUnpushed(
        entry.physical,
        historyExec,
        await getDefaultRef(),
      );
      const category = merged || unpushedCommits === 0 ? 'safe' : 'caution';
      return buildCandidate({
        category,
        sizeEst: null,
        dirtyFiles,
        unpushedCommits,
        merged,
        idleDays,
      });
    }

    let dirtyFiles = 0;
    let merged = false;
    let unpushedCommits = 0;
    if (dirExists && !missingGitLink) {
      const inspectedDirtyFiles = await readCleanupDirtyFiles(
        entry.physical,
        probeExec,
        checkActiveGitOp,
        managed,
        deps?.protectUninspectable,
        probeCircuit,
      );
      if (inspectedDirtyFiles === null) {
        const sizeEst = targetKey !== undefined || skipAllDiskSize || skipProtectedDiskSize
          ? null : await estimateDisk(entry.physical);
        return buildCandidate({ category: 'protected', sizeEst, protectedReason: 'check-unavailable' });
      }
      dirtyFiles = inspectedDirtyFiles;
      if (!(skipCautionDetails && dirtyFiles > 0)) {
        const refState = await inspectMergeAndUnpushed(entry.physical, historyExec, await getDefaultRef());
        merged = refState.merged;
        unpushedCommits = refState.unpushedCommits;
      }
    }

    const [sizeEst, idleDays] = await Promise.all([
      targetKey !== undefined || skipAllDiskSize
        ? Promise.resolve(null)
        : dirExists
          ? estimateDisk(entry.physical)
          : Promise.resolve({ bytes: 0, approximate: false }),
      dirExists && targetKey === undefined && !skipCautionDetails
        ? missingGitLink
          ? readWorktreeStatMtimeMs(entry.physical).then((statMtimeMs) =>
              statMtimeMs > 0 ? Math.max(0, Math.floor((nowMs - statMtimeMs) / MS_PER_DAY)) : 0,
            )
          : computeIdleDays(entry.physical, historyExec, nowMs)
        : Promise.resolve(0),
    ]);

    let residualCovered = false;
    if (missingGitLink && managed && failedRecycle) {
      const verifyResidual =
        deps?.verifyFailedRecycleResidual ??
        ((wtPath: string, repoPath: string, preloadedRecord?: WorktreeRecycleRecord | null) =>
          verifyFailedRecycleResidual(wtPath, repoPath, preloadedRecord, fs));
      const residualCheck = await verifyResidual(
        entry.physical,
        physicalRepo,
        failedRecordsByKey.get(entry.key),
      ).catch(() => ({ covered: false, identity: null }));
      residualCovered = residualCheck.covered;
    }

    const category: WorktreeCleanupCandidate['category'] = missingGitLink
      ? managed && failedRecycle && residualCovered
        ? 'safe'
        : 'caution'
      : (dirExists || dirMissing) && managed && dirtyFiles === 0 && (merged || unpushedCommits === 0)
        ? 'safe'
        : 'caution';

    return buildCandidate({
      category,
      sizeEst,
      dirtyFiles,
      unpushedCommits,
      merged,
      idleDays,
    });
  };

  let previousAdmission = Promise.resolve();
  const inspectCandidates = deduped.map(entry => {
    if (!demand) return () => inspectCandidate(entry);
    const previous = previousAdmission;
    const admission = Promise.withResolvers<void>();
    previousAdmission = admission.promise;
    return async () => {
      try {
        if (demand.aborted) return unfinishedCandidate(entry);
        const result = await waitForWorktreeProbe(inspectCandidate(entry, async check => {
          await waitForWorktreeProbe(previous, demand);
          if (demand.aborted) return false;
          const allowed = check();
          admission.resolve();
          return allowed;
        }), demand);
        return result ?? unfinishedCandidate(entry);
      } finally {
        await waitForWorktreeProbe(previous, demand);
        admission.resolve();
      }
    };
  });
  const items = await mapBounded(inspectCandidates, probeConcurrency, inspect => inspect());

  if (probeCircuit && probeCircuit.skippedCount > 0) {
    log.info('idle worktree git probe circuit tripped for scan; failing closed for remaining entries', {
      timeoutCount: probeCircuit.timeoutCount,
      skippedCount: probeCircuit.skippedCount,
      trippedProbes: probeCircuit.trippedProbes,
    });
  }

  const order: Record<WorktreeCleanupCandidate['category'], number> = {
    safe: 0,
    caution: 1,
    protected: 2,
  };
  items.sort((a, b) => {
    if (order[a.category] !== order[b.category]) return order[a.category] - order[b.category];
    return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
  });

  let retryLater = queueDeferred && unvisited.size === 0 && !nextCursor;
  if (unvisited.size > 0) {
    let resumeAfter = after ?? '';
    for (const entry of deduped) {
      if (entry.registrationPath === current?.path) continue;
      if (unvisited.has(entry.registrationPath)) break;
      resumeAfter = entry.registrationPath;
    }
    retryLater = queueDeferred && resumeAfter === (after ?? '');
    nextCursor = writeWorktreeStorageCursor(cursorScope, resumeAfter);
  }

  const publishedItems = demand && !options?.includeSizeTimestamp ? items.filter(item => !item.unchecked) : items;
  let totalIdleBytes = 0;
  let safeReclaimableBytes = 0;
  for (const item of publishedItems) {
    if (item.category !== 'protected') {
      totalIdleBytes += item.sizeBytes ?? 0;
      if (item.category === 'safe') safeReclaimableBytes += item.sizeBytes ?? 0;
    }
  }

  const shouldCollectRepoMeta = targetKey === undefined && autoCleanupMinIdleDays === undefined;
  const mainBranch = shouldCollectRepoMeta
    ? parseMainPorcelainBranch(worktreesRes.stdout)
    : undefined;
  const resolveLocalDefaultBranch = async (): Promise<string | undefined> => {
    if (!shouldCollectRepoMeta || !mainBranch || (deps?.gitExec && !deps.readDefaultRef)) {
      return undefined;
    }
    const defaultRef = await getDefaultRef();
    const candidateName = localBranchNameFromRef(defaultRef);
    if (!candidateName) return undefined;
    if (candidateName === mainBranch || deps?.gitExec) return candidateName;
    try {
      await exec(['rev-parse', '--verify', `refs/heads/${candidateName}^{commit}`], physicalRepo, GIT_READ_OPTS);
      return candidateName;
    } catch {
      return undefined;
    }
  };
  const [usesMultibox, diskSpace, defaultBranch] = demand?.aborted ? [false, null, undefined] as const : await Promise.all([
    deps?.usesMultibox !== undefined
      ? Promise.resolve(deps.usesMultibox)
      : shouldCollectRepoMeta && !deps?.gitExec
        ? shouldUseMultibox(physicalRepo, { purpose: 'remove' }).catch(() => false)
        : Promise.resolve(false),
    deps?.readDiskSpace !== undefined
      ? deps.readDiskSpace(physicalRepo).catch(() => null)
      : shouldCollectRepoMeta && !deps?.gitExec
        ? readVolumeDiskSpace(physicalRepo)
        : Promise.resolve(null),
    resolveLocalDefaultBranch(),
  ]);

  return {
    baseRepo: physicalRepo,
    items: publishedItems,
    ...(demand && options?.includeSizeTimestamp ? { measuredCount, candidateCount: deduped.length, ...(nextCursor ? { nextCursor } : {}) } : {}),
    ...(demand && options?.includeSizeTimestamp && retryLater ? { retryLater } : {}),
    ...(options?.includeSizeTimestamp && probesPending ? { probesPending } : {}),
    ...(options?.includeSizeTimestamp && sizeMeasuredAt !== undefined ? { sizeMeasuredAt } : {}),
    totalIdleBytes,
    safeReclaimableBytes,
    isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
    ...(usesMultibox ? { usesMultibox: true } : {}),
    ...(diskSpace ? { diskFreeBytes: diskSpace.freeBytes, diskTotalBytes: diskSpace.totalBytes } : {}),
    ...(mainBranch ? { mainBranch } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
  };
}

async function inspectMergeAndUnpushed(
  worktreePath: string,
  exec: typeof gitExec,
  defaultRef: string | undefined,
): Promise<{ merged: boolean; unpushedCommits: number }> {
  let merged = false;
  let unpushedCommits = 0;
  if (defaultRef) {
    try {
      await exec(['merge-base', '--is-ancestor', 'HEAD', defaultRef], worktreePath, GIT_READ_OPTS);
      merged = true;
    } catch {
      merged = false;
    }
  }

  if (!merged) {
    let compareRef: string | undefined;
    try {
      const up = await exec(
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        worktreePath,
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
          worktreePath,
          GIT_READ_OPTS,
        );
        const count = Number(countRes.stdout.trim());
        unpushedCommits = Number.isFinite(count) && count >= 0 ? count : 1;
      } catch {
        unpushedCommits = 1;
      }
    } else {
      unpushedCommits = 1;
    }
  }
  return { merged, unpushedCommits };
}

export async function cleanupIdleWorktrees(
  req: WorktreeDirectCleanupRequest,
  deps?: IdleCleanupDeps,
): Promise<WorktreeDirectCleanupResult> {
  return withWorktreeProbeEntry('removal', () => withoutSizeMeasurements(() => cleanupWorktrees(req, deps, false)));
}

async function cleanupWorktrees(
  req: WorktreeDirectCleanupRequest,
  deps: IdleCleanupDeps | undefined,
  automatic: boolean,
): Promise<WorktreeDirectCleanupResult> {
  const exec = deps?.gitExec ?? gitExec;
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const withLock = deps?.withLock ?? withWorktreeResourceLock;
  const withLegacyGuard =
    deps?.withLegacyGuard ??
    (deps?.gitExec ? <T>(fn: (isHeld: () => boolean) => Promise<T>) => fn(() => true) : runtimeGuard);
  const checkActiveGitOp =
    deps?.hasActiveGitOperation ??
    (deps?.gitExec
      ? async () => false
      : (wtPath: string) =>
          hasActiveGitOperation(
            wtPath,
            { timeoutMs: GIT_READ_OPTS.timeoutMs, repairSafeDirectory: false, avoidMacGitInstallPrompt: true },
            exec,
          ));
  const allowUnpushed = req.allowUnpushed === true;
  const force = !automatic && req.force === true;
  const readAutoPolicy = automatic ? getWorktreeAutoCleanupPolicy : undefined;

  const physicalRepo = await resolveMainRepoRoot(req.baseRepo, exec, realpathFn);
  const repoRootKey = normalizePathKey(physicalRepo);
  const useMultibox = !deps?.gitExec && await shouldUseMultibox(physicalRepo, { purpose: 'remove' });

  const requestedPaths = new Map<string, { physicalPath: string; isSymlink: boolean }>();
  const resolvedEntries = await mapBounded(req.paths, 16, async (requestedPath) => {
    let isSymlink = false;
    try {
      isSymlink = (await fs.lstat(requestedPath, { bigint: true })).isSymbolicLink();
    } catch {
    }
    const physicalPath = await safeRealpath(requestedPath, realpathFn);
    return { physicalPath, isSymlink };
  });
  for (const entry of resolvedEntries) {
    const key = normalizePathKey(entry.physicalPath);
    if (!requestedPaths.has(key)) requestedPaths.set(key, entry);
  }

  const findMatchingStoreRecords = async (targetKey: string) => {
    const matching: ReturnType<typeof store.getAll> = [];
    try {
      for (const meta of store.getAll()) {
        const metaKey = normalizePathKey(await safeRealpath(meta.path, realpathFn));
        if (metaKey === targetKey) matching.push(meta);
      }
    } catch (error) {
      if (automatic) throw error;
    }
    return matching;
  };

  const cleanStaleStoreRecords = async (matching: ReturnType<typeof store.getAll>) => {
    try {
      for (const meta of matching) {
        if (deps?.assertWriteAllowed) await store.del(meta.sessionId, meta, undefined, deps.assertWriteAllowed);
        else await store.del(meta.sessionId, meta);
      }
    } catch {
    }
  };

  const results: WorktreeDirectCleanupItemResult[] = [];
  let removedCount = 0;
  let reclaimedBytes: number | null = 0;

  await withLegacyGuard(async (isLegacyGuardHeld) => {
    for (const [targetKey, { physicalPath: targetPath, isSymlink: requestedSymlink }] of requestedPaths) {
      if (readAutoPolicy && !readAutoPolicy().enabled) break;
      if (!isLegacyGuardHeld()) {
        results.push({
          path: targetPath,
          name: path.basename(targetPath),
          ok: false,
          reclaimedBytes: 0,
          skippedReason: 'failed',
        });
        continue;
      }

      const candidate = { path: targetPath, name: path.basename(targetPath) };
      if (
        requestedSymlink ||
        targetKey === repoRootKey ||
        (!force && !isDirectManagedWorktreeChild(physicalRepo, targetPath))
      ) {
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
          const missingGitLinkKeys = new Set<string>();
          const { items: [fresh] } = await inspectCleanupCandidates(physicalRepo, deps, {
            targetKey,
            outMissingGitLinkKeys: missingGitLinkKeys,
          });
          if (!fresh) {
            return { path: candidate.path, name: candidate.name, ok: false, reclaimedBytes: 0, skippedReason: 'missing' };
          }
          if (!force && (!fresh.managed || !isDirectManagedWorktreeChild(physicalRepo, fresh.path))) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'not-managed' };
          }
          if (fresh.category === 'protected') {
            if (
              !force ||
              fresh.protectedReason === 'running-session' ||
              fresh.protectedReason === 'check-unavailable'
            ) {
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
                      : fresh.protectedReason === 'check-unavailable'
                        ? 'failed'
                        : 'active-session',
              };
            }
          }
          if (!force && fresh.dirtyFiles > 0) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'dirty' };
          }
          if (!force && fresh.unpushedCommits > 0 && !allowUnpushed) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'unpushed' };
          }

          let beforeDirectoryIdentity: string | null = null;
          try {
            const st = await fs.lstat(fresh.path, { bigint: true });
            if (st.isSymbolicLink() || !st.isDirectory()) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'not-managed' };
            }
            beforeDirectoryIdentity = await readDirectoryIdentity(fresh.path, fs);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'missing' };
            }
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
          }

          const freshMissingGitLink =
            missingGitLinkKeys.has(targetKey) ||
            (!deps?.gitExec && !(await hasOwnGitLink(fresh.path)));

          let actualDirtyFiles = fresh.dirtyFiles;
          let actualUnpushedCommits = fresh.unpushedCommits;
          let actualMerged = fresh.merged;
          let needsForceBackup = force && fresh.dirtyFiles > 0;
          if (force && fresh.category === 'protected' && !freshMissingGitLink) {
            const inspectedDirty = await readCleanupDirtyFiles(fresh.path, exec, checkActiveGitOp, fresh.managed);
            actualDirtyFiles = inspectedDirty ?? 1;
            const refState = await inspectMergeAndUnpushed(
              fresh.path,
              exec,
              await resolveFallbackDefaultRef(exec, physicalRepo, deps?.readDefaultRef),
            );
            actualMerged = refState.merged;
            actualUnpushedCommits = refState.unpushedCommits;
            needsForceBackup = actualDirtyFiles > 0 || actualUnpushedCommits > 0;
          }

          const size = automatic ? null : await (deps?.estimateDiskBytes?.(fresh.path) ?? estimateDirectoryDiskBytes(fresh.path, 'before-removal'));

          if (!freshMissingGitLink && (actualUnpushedCommits > 0 || needsForceBackup)) {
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
              log.warn('direct cleanup snapshot failed', {
                path: fresh.path,
                force,
                error: err instanceof Error ? err.message : String(err),
              });
              if (!force) {
                return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
              }
            }
          }

          const matchingStoreRecords = await findMatchingStoreRecords(targetKey);
          if (automatic && matchingStoreRecords.some(meta => meta.pendingCommit !== undefined)) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'active-session' };
          }

          if (!force && !freshMissingGitLink && await readCleanupDirtyFiles(fresh.path, exec, checkActiveGitOp, true)) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'dirty' };
          }

          const idleDays = automatic
            ? await computeIdleDays(fresh.path, exec, deps?.now?.() ?? Date.now())
            : 0;
          if (!isLegacyGuardHeld()) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
          }
          if (!force && (deps?.hasKeepSentinel ?? hasKeepSentinel)(fresh.path)) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'keep-sentinel' };
          }
          const policyBeforeRemove = readAutoPolicy?.();
          if (policyBeforeRemove && (!policyBeforeRemove.enabled || fresh.category !== 'safe' || idleDays < policyBeforeRemove.idleDays)) {
            return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0 };
          }

          const preRemoveLeaseReader =
            deps?.readRuntimeLeasePaths ??
            (!deps?.readActiveSessionPaths && !deps?.loadLiveSessionKeys ? readWorktreeRuntimePaths : undefined);
          if (preRemoveLeaseReader) {
            const preRemoveLeases = await preRemoveLeaseReader().catch(() => null);
            if (preRemoveLeases === null) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
            }
            const preRemoveKeys = new Set(
              await mapBounded([...preRemoveLeases], 16, async (p) =>
                deps?.realpath
                  ? normalizePathKey(await safeRealpath(p, realpathFn))
                  : physicalWorktreeKey(p).catch(() => normalizePathKey(p)),
              ),
            );
            if (matchesPathKeySet(targetKey, preRemoveKeys)) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'active-session' };
            }
          }
          if (deps?.readRunningSessionPaths) {
            const preRemoveRunning = await deps.readRunningSessionPaths().catch(() => null);
            if (preRemoveRunning === null) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
            }
            const preRemoveRunningKeys = new Set(
              await mapBounded(preRemoveRunning, 16, async (p) =>
                deps?.realpath
                  ? normalizePathKey(await safeRealpath(p, realpathFn))
                  : physicalWorktreeKey(p).catch(() => normalizePathKey(p)),
              ),
            );
            if (matchesPathKeySet(targetKey, preRemoveRunningKeys)) {
              return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'active-session' };
            }
          }

          try {
            deps?.assertWriteAllowed?.();
            if (freshMissingGitLink) {
              if (
                automatic ||
                !fresh.managed ||
                !isDirectManagedWorktreeChild(physicalRepo, fresh.path) ||
                !beforeDirectoryIdentity
              ) {
                return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
              }
              if (!force) {
                const verifyResidual =
                  deps?.verifyFailedRecycleResidual ??
                  ((wtPath: string, repoPath: string, preloadedRecord?: WorktreeRecycleRecord | null) =>
                    verifyFailedRecycleResidual(wtPath, repoPath, preloadedRecord, fs));
                const residual = await verifyResidual(fresh.path, physicalRepo).catch(() => ({
                  covered: false,
                  identity: null,
                }));
                if (
                  !fresh.failedRecycle ||
                  !residual.covered ||
                  !residual.identity ||
                  residual.identity !== beforeDirectoryIdentity
                ) {
                  return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'dirty' };
                }
              }
              await reapAbandonedWorktreeRuntimeLeases(fresh.path, deps?.assertWriteAllowed);
              if (force && fresh.protectedReason === 'locked') {
                await exec(['worktree', 'unlock', fresh.path], physicalRepo, { avoidMacGitInstallPrompt: true }).catch(() => {});
              }
              const currentIdentity = await readDirectoryIdentity(fresh.path, fs).catch(() => null);
              if (!currentIdentity || currentIdentity !== beforeDirectoryIdentity) {
                return { path: fresh.path, name: fresh.name, ok: false, reclaimedBytes: 0, skippedReason: 'failed' };
              }
              await removeDirectoryWithBoundedRetries((target, options) => {
                deps?.assertWriteAllowed?.();
                return fs.rm(target, options);
              }, fresh.path);
              await exec(['worktree', 'prune'], physicalRepo, { avoidMacGitInstallPrompt: true }).catch(() => {});
            } else if (useMultibox) {
              await reapAbandonedWorktreeRuntimeLeases(fresh.path, deps?.assertWriteAllowed);
              if (force && fresh.protectedReason === 'locked') {
                await exec(['worktree', 'unlock', fresh.path], physicalRepo, { avoidMacGitInstallPrompt: true }).catch(() => {});
              }
              await exec(buildMultiboxRemoveArgs(fresh.path, { force }), physicalRepo, { extraEnv: buildMultiboxGitEnv(), avoidMacGitInstallPrompt: true });
            } else if (force && fresh.protectedReason === 'locked') {
              await exec(['worktree', 'remove', '--force', '--force', fresh.path], physicalRepo, { avoidMacGitInstallPrompt: true });
            } else if (force) {
              await exec(['worktree', 'remove', '--force', fresh.path], physicalRepo, { avoidMacGitInstallPrompt: true });
            } else {
              await exec(['worktree', 'remove', fresh.path], physicalRepo, { avoidMacGitInstallPrompt: true });
            }
          } catch (err) {
            log.warn('worktree removal command failed', {
              path: fresh.path,
              useMultibox,
              force,
              missingGitLink: freshMissingGitLink,
              error: err instanceof Error ? err.message : String(err),
            });
            return {
              path: fresh.path,
              name: fresh.name,
              ok: false,
              reclaimedBytes: 0,
              skippedReason: classifyDirectCleanupRemovalFailure(err),
            };
          }

          invalidateWorktreeSizeCache(fresh.path);
          await cleanStaleStoreRecords(matchingStoreRecords);
          if (fresh.failedRecycle && !deps?.listFailedRecyclePaths) {
            try {
              const recycleRecord = await readRecycleRecord(fresh.path);
              if (
                recycleRecord &&
                !['removed', 'restoring', 'restored'].includes(recycleRecord.phase)
              ) {
                recycleRecord.phase = 'removed';
                recycleRecord.reason = undefined;
                recycleRecord.nextAttemptAt = 0;
                await writeRecycleRecord(recycleRecord, undefined, deps?.assertWriteAllowed);
              }
            } catch {
            }
          }

          let branchDeleted = false;
          const currentPolicy = readAutoPolicy?.();
          const deleteMergedBranches = currentPolicy
            ? currentPolicy.enabled && currentPolicy.deleteMergedBranches && idleDays >= currentPolicy.idleDays
            : req.deleteMergedBranches !== false;
          if (
            deleteMergedBranches &&
            fresh.branch &&
            CINDY_BRANCH_PATTERN.test(fresh.branch) &&
            (actualMerged || actualUnpushedCommits === 0)
          ) {
            try {
              await exec(['branch', '-d', fresh.branch], physicalRepo, GIT_READ_OPTS);
              branchDeleted = true;
            } catch {
            }
          }

          return {
            path: fresh.path,
            name: fresh.name,
            ok: true,
            reclaimedBytes: size?.bytes ?? null,
            ...(branchDeleted ? { branchDeleted } : {}),
          };
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        log.warn('direct cleanup failed to acquire worktree lock', {
          path: candidate.path,
          error: errorMessage,
        });
        itemResult = {
          path: candidate.path,
          name: candidate.name,
          ok: false,
          reclaimedBytes: 0,
          skippedReason: /busy/i.test(errorMessage) ? 'busy' : 'failed',
        };
      }

      results.push(itemResult);
      if (itemResult.ok) {
        removedCount += 1;
        reclaimedBytes = addReclaimedWorktreeBytes(reclaimedBytes, itemResult.reclaimedBytes);
      }
    }
  });

  return { removedCount, reclaimedBytes, results };
}

export { getWorktreeAutoCleanupPolicy, setWorktreeAutoCleanupPolicy } from './autoCleanupPolicyCore.js';
export { configureWorktreeAutoCleanupPolicyStore as _setWorktreeAutoCleanupPolicyStoreForTest } from './autoCleanupPolicyCore.js';

function extractActiveSessionPaths(
  refs: readonly LocalWorktreeReference[],
): Array<{ path: string; running: boolean }> {
  const out: Array<{ path: string; running: boolean }> = [];
  for (const ref of refs) {
    if (ref.status === 'archived' || ref.status === 'deleted') continue;
    const running = ref.status === 'running';
    if (ref.worktreePath) out.push({ path: ref.worktreePath, running });
    if (ref.workingDir) out.push({ path: ref.workingDir, running });
  }
  return out;
}

function extractFailedRecycleRecords(records: readonly WorktreeRecycleRecord[]): WorktreeRecycleRecord[] {
  return records.filter(
    (record) =>
      !['removed', 'restoring', 'restored'].includes(record.phase) &&
      !record.meta.ephemeral &&
      record.retryPolicy?.state !== 'kept' &&
      (record.attempts > 0 || !!record.reason),
  );
}

function extractFailedRecyclePaths(records: readonly WorktreeRecycleRecord[]): string[] {
  return extractFailedRecycleRecords(records).map((record) => record.meta.path);
}

function extractKeptRecyclePaths(records: readonly WorktreeRecycleRecord[]): string[] {
  return records
    .filter((record) => record.retryPolicy?.state === 'kept' || record.phase === 'restoring')
    .map((record) => record.meta.path);
}

function collectKnownBaseReposFromEvidence(
  records: readonly WorktreeRecycleRecord[],
  refs: readonly LocalWorktreeReference[],
): string[] {
  const candidates = new Set<string>();
  for (const meta of store.getAll()) {
    if (meta.baseRepo) candidates.add(meta.baseRepo);
  }
  for (const record of records) {
    if (record.meta.baseRepo) candidates.add(record.meta.baseRepo);
  }
  for (const ref of refs) {
    const rawDir = ref.worktreePath || ref.workingDir;
    if (!rawDir) continue;
    const normalized = rawDir.replace(/\\/g, '/');
    if (normalized.includes('/dialogues/')) continue;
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
  return [...candidates].slice(0, MAX_OVERVIEW_REPOS * 4);
}

interface AdmittedStorageRepos {
  roots: readonly string[];
  listCandidates: (root: string) => Promise<WorktreeCleanupCandidatesResponse>;
}

async function scanStorageOverview(
  deps: IdleCleanupDeps | undefined,
  mode: { kind: 'ui' } & Pick<InspectCandidatesOptions, 'sizeMode' | 'includeSizeTimestamp' | 'demand' | 'requestedRepo' | 'page'> | { kind: 'auto'; minIdleDays: number },
  admittedRepos?: AdmittedStorageRepos,
): Promise<WorktreeStorageOverviewResponse> {
  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  const rawExec = deps?.gitExec ?? gitExec;
  const maxConcurrentGit =
    mode.kind === 'auto' ? AUTO_CLEANUP_MAX_CONCURRENT_GIT : OVERVIEW_MAX_CONCURRENT_GIT;
  const repoConcurrency =
    mode.kind === 'auto' ? AUTO_CLEANUP_REPO_CONCURRENCY : OVERVIEW_REPO_CONCURRENCY;
  const requestSignal = mode.kind === 'ui' ? mode.demand : undefined;
  const limitedExec = wrapGitExecWithLimiter(requestSignal
    ? (args, cwd, opts) => rawExec(args, cwd, { ...opts, signal: requestSignal })
    : rawExec, maxConcurrentGit);

  const needsLiveKeysViaDefaultLoader = !admittedRepos && !deps?.loadLiveSessionKeys && !deps?.readActiveSessionPaths;
  const needsDefaultRefs = !admittedRepos && (
    !deps?.listKnownBaseRepos || !deps?.readActiveSessionPaths || needsLiveKeysViaDefaultLoader
  );
  const needsDefaultRecords = !admittedRepos && (
    !deps?.listKnownBaseRepos || !deps?.listFailedRecyclePaths || !deps?.listKeptRecyclePaths
  );

  const [defaultRefs, defaultRecords] = await Promise.all([
    needsDefaultRefs
      ? readDefaultLocalWorktreeReferences()
      : Promise.resolve([] as readonly LocalWorktreeReference[]),
    needsDefaultRecords
      ? readDefaultRecycleRecords()
      : Promise.resolve([] as readonly WorktreeRecycleRecord[]),
  ]);

  const [rawRepos, activeEntriesResult, liveSessionKeys, runningPathsRaw, runtimeLeasePathsRaw, failedPathsRaw, keptPathsRaw] =
    await Promise.all([
      admittedRepos
        ? Promise.resolve(admittedRepos.roots)
        : deps?.listKnownBaseRepos
          ? deps.listKnownBaseRepos()
          : Promise.resolve(collectKnownBaseReposFromEvidence(defaultRecords, defaultRefs ?? [])),
      deps?.readActiveSessionPaths
        ? deps
            .readActiveSessionPaths()
            .then((entries) => ({ entries, failed: false }))
            .catch(() => ({ entries: [] as Array<{ path: string; running: boolean }>, failed: true }))
        : Promise.resolve({
            entries: extractActiveSessionPaths(defaultRefs ?? []),
            failed: defaultRefs === null,
          }),
      deps?.loadLiveSessionKeys
        ? deps.loadLiveSessionKeys().catch(() => null)
        : needsLiveKeysViaDefaultLoader
          ? loadLiveSessionPathKeys({ preloadedReferences: defaultRefs })
          : Promise.resolve(undefined),
      deps?.readRunningSessionPaths
        ? deps.readRunningSessionPaths().catch(() => null)
        : Promise.resolve([] as readonly string[]),
      deps?.readRuntimeLeasePaths
        ? deps.readRuntimeLeasePaths().catch(() => null)
        : needsLiveKeysViaDefaultLoader
          ? readWorktreeRuntimePaths().catch(() => null)
          : Promise.resolve(new Set<string>()),
      deps?.listFailedRecyclePaths
        ? deps.listFailedRecyclePaths()
        : Promise.resolve(extractFailedRecyclePaths(defaultRecords)),
      deps?.listKeptRecyclePaths
        ? deps.listKeptRecyclePaths()
        : Promise.resolve(extractKeptRecyclePaths(defaultRecords)),
    ]);

  const uniqueRoots: string[] = [];
  const seenKeys = new Set<string>();
  let unavailableRoots = 0;
  const isGitUnavailable = createGitUnavailableCheck(limitedExec, GIT_READ_OPTS);
  for (const raw of mode.kind === 'ui' && mode.requestedRepo && !admittedRepos ? [mode.requestedRepo] : rawRepos) {
    if (uniqueRoots.length >= (mode.kind === 'ui' && mode.demand ? 1 : MAX_OVERVIEW_REPOS)) break;
    if (requestSignal?.aborted) {
      unavailableRoots += 1;
      break;
    }
    try {
      const repoRoot = admittedRepos ? raw : await resolveMainRepoRoot(raw, limitedExec, realpathFn, {
        requireGitRepo: true, rejectUnverified: mode.kind === 'ui' && mode.requestedRepo !== undefined, signal: requestSignal, deps,
      });
      if (!repoRoot) continue;
      const key = normalizePathKey(repoRoot);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      uniqueRoots.push(repoRoot);
    } catch (err) {
      unavailableRoots += 1;
      logRepositoryCheckFailure(err);
      if (await isGitUnavailable(err)) break;
    }
  }

  if (uniqueRoots.length === 0) {
    return {
      repos: [],
      ...(unavailableRoots ? { unavailableCount: unavailableRoots } : {}),
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
    };
  }

  const sharedSnapshot = await resolveSnapshotSets(
    deps,
    realpathFn,
    activeEntriesResult.entries,
    liveSessionKeys,
    failedPathsRaw,
    keptPathsRaw,
    {
      activeReadFailed: activeEntriesResult.failed,
      runningPathsRaw,
      runtimeLeasePathsRaw,
      failedRecords: deps?.listFailedRecyclePaths ? [] : extractFailedRecycleRecords(defaultRecords),
    },
  );

  const inspectOptions: InspectCandidatesOptions =
    mode.kind === 'auto'
      ? {
          sharedSnapshot,
          gitExecOverride: limitedExec,
          probeConcurrency: AUTO_CLEANUP_MAX_CONCURRENT_GIT,
          skipAllDiskSize: true,
          autoCleanupMinIdleDays: mode.minIdleDays,
        }
      : {
          sharedSnapshot,
          gitExecOverride: limitedExec,
          probeConcurrency: OVERVIEW_MAX_CONCURRENT_GIT,
          sizeMode: mode.sizeMode,
          demand: mode.demand,
          page: mode.page,
          includeSizeTimestamp: mode.includeSizeTimestamp,
          skipProtectedDiskSize: true,
          skipCautionDetails: true,
        };

  let sizeMeasuredAt: number | undefined;
  let probesPending = false;
  const [perRepo, deniedManagedDirs] = await Promise.all([
    mapBounded(
      uniqueRoots,
      repoConcurrency,
      async (repoRoot): Promise<{ repo?: WorktreeRepoStorageOverview; unavailableCount: number }> => {
        try {
          const listing = admittedRepos
            ? await admittedRepos.listCandidates(repoRoot)
            : await inspectCleanupCandidates(repoRoot, deps, inspectOptions);
          probesPending ||= listing.probesPending === true;
          if (listing.sizeMeasuredAt !== undefined) {
            sizeMeasuredAt = Math.min(sizeMeasuredAt ?? Infinity, listing.sizeMeasuredAt);
          }
          const safeItems = listing.items.filter((i) => i.category === 'safe');
          const idleItems = listing.items.filter((i) => i.category !== 'protected' && !i.unchecked);
          const unavailableCount = listing.items.filter((i) => i.unchecked || i.protectedReason === 'check-unavailable').length
            || Number(listing.nextCursor !== undefined || (listing.items.length === 0 && requestSignal?.aborted === true));
          if (idleItems.length === 0 && !listing.candidateCount) return { unavailableCount };
          const activeCount = listing.items.filter((i) => i.category === 'protected' && !i.unchecked).length;
          return {
            unavailableCount,
            repo: {
              baseRepo: listing.baseRepo,
              name: path.basename(listing.baseRepo),
              idleCount: idleItems.length,
              safeCount: safeItems.length,
              activeCount,
              ...(listing.candidateCount === undefined ? {} : { candidateCount: listing.candidateCount, measuredCount: listing.measuredCount, ...(listing.nextCursor ? { nextCursor: listing.nextCursor } : {}), ...(listing.retryLater ? { retryLater: true } : {}) }),
              totalIdleBytes: listing.totalIdleBytes,
              safeReclaimableBytes: listing.safeReclaimableBytes,
              safePaths: safeItems.map((i) => i.path),
            },
          };
        } catch (error) {
          logRepositoryCheckFailure(error);
          return { unavailableCount: 1 };
        }
      },
    ),
    mode.kind === 'ui' ? countDeniedManagedDirectories(uniqueRoots, requestSignal) : Promise.resolve(0),
  ]);

  const repos = perRepo
    .flatMap(item => item.repo ? [item.repo] : [])
    .sort((a, b) => b.totalIdleBytes - a.totalIdleBytes);

  const totalIdleBytes = repos.reduce((sum, r) => sum + r.totalIdleBytes, 0);
  const safeReclaimableBytes = repos.reduce((sum, r) => sum + r.safeReclaimableBytes, 0);
  const unavailableCount = perRepo.reduce((sum, item) => sum + item.unavailableCount, unavailableRoots) + deniedManagedDirs;

  return {
    repos,
    ...(probesPending ? { probesPending } : {}),
    ...(sizeMeasuredAt !== undefined ? { sizeMeasuredAt } : {}),
    totalIdleBytes,
    safeReclaimableBytes,
    ...(unavailableCount > 0 ? { unavailableCount } : {}),
    isMacOs: deps?.isMacOs ?? process.platform === 'darwin',
  };
}

const storageOverviewInFlight = new Map<string, Promise<WorktreeStorageOverviewResponse>>();

function currentOverviewOwnerScopeKey(): string {
  const snap = getCurrentDbClientSnapshot();
  return snap ? `${snap.userId ?? ''}:${snap.clientEpoch}` : '';
}

export function legacyWorktreeCandidates(response: WorktreeCleanupCandidatesResponse) {
  const { candidateCount: _count, measuredCount: _measured, nextCursor: _next, retryLater: _retry, ...legacy } = response;
  const items = response.items.filter(item => !item.unchecked).map(({ sizeMeasuredAt: _time, ...item }) => item);
  return { ...legacy, items, totalIdleBytes: items.reduce((sum, item) =>
    sum + (item.category === 'protected' ? 0 : item.sizeBytes ?? 0), 0) };
}

export function legacyWorktreeOverview(response: WorktreeStorageOverviewResponse) {
  return { ...response, repos: response.repos
    .filter(repo => repo.idleCount > 0)
    .map(({ candidateCount: _count, measuredCount: _measured, nextCursor: _next, retryLater: _retry, ...repo }) => repo) };
}

export async function listWorktreeStorageOverview(
  deps?: IdleCleanupDeps,
  admittedRepos?: AdmittedStorageRepos,
  sizing?: Pick<InspectCandidatesOptions, 'sizeMode' | 'includeSizeTimestamp' | 'demand' | 'requestedRepo' | 'page'>,
): Promise<WorktreeStorageOverviewResponse> {
  if (admittedRepos || sizing?.demand) return withWorktreeProbeEntry('overview', () => scanStorageOverview(deps, { kind: 'ui', ...sizing }, admittedRepos));
  if (deps !== undefined) {
    return scanStorageOverview(deps, { kind: 'ui', ...sizing });
  }
  const scopeKey = `${currentOverviewOwnerScopeKey()}:${sizing?.sizeMode ?? 'background'}:${sizing?.includeSizeTimestamp === true}`;
  const existing = storageOverviewInFlight.get(scopeKey);
  if (existing) return existing;
  const promise = withWorktreeProbeEntry('overview', () => scanStorageOverview(undefined, { kind: 'ui', ...sizing }));
  const tracked = promise.finally(() => {
    if (storageOverviewInFlight.get(scopeKey) === tracked) {
      storageOverviewInFlight.delete(scopeKey);
    }
  });
  storageOverviewInFlight.set(scopeKey, tracked);
  return tracked;
}

const autoCleanupInFlight = new Map<ReturnType<typeof getCurrentDbClientSnapshot>, Promise<number>>();
let autoCleanupDebounceTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleIdleWorktreeAutoCleanupAfterPolicyChange(delayMs = 15_000): void {
  if (autoCleanupDebounceTimer) {
    clearTimeout(autoCleanupDebounceTimer);
    autoCleanupDebounceTimer = null;
  }
  if (isHostClientMode() || !getWorktreeAutoCleanupPolicy().enabled) return;
  autoCleanupDebounceTimer = setTimeout(() => {
    autoCleanupDebounceTimer = null;
    void runIdleWorktreeAutoCleanupIfEnabled().catch(() => undefined);
  }, delayMs);
  autoCleanupDebounceTimer.unref?.();
}

export async function runIdleWorktreeAutoCleanupIfEnabled(
  deps?: IdleCleanupDeps,
): Promise<number> {
  if (isHostClientMode()) return 0;
  const initialPolicy = getWorktreeAutoCleanupPolicy();
  if (!initialPolicy.enabled) return 0;
  const owner = getCurrentDbClientSnapshot();
  const existing = autoCleanupInFlight.get(owner);
  if (existing) return existing;
  const assertWriteAllowed = () => {
    if (owner !== getCurrentDbClientSnapshot()) throw new Error('Worktree cleanup account changed');
    deps?.assertWriteAllowed?.();
  };

  const task = withWorktreeProbeEntry('auto-cleanup', () => runWithLowPriorityGit(async () => {
    let totalRemoved = 0;
    try {
      const overview = await scanStorageOverview(deps, {
        kind: 'auto',
        minIdleDays: initialPolicy.idleDays,
      });
      for (const repo of overview.repos) {
        if (owner !== getCurrentDbClientSnapshot() || !getWorktreeAutoCleanupPolicy().enabled) break;
        if (repo.safePaths.length === 0) continue;
        try {
          const res = await withoutSizeMeasurements(() => cleanupWorktrees(
            { baseRepo: repo.baseRepo, paths: repo.safePaths },
            { ...deps, assertWriteAllowed },
            true,
          ));
          totalRemoved += res.removedCount;
        } catch (err) {
          log.warn('idle worktree auto-cleanup skipped a repository due to error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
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
  }));

  const pending = task.finally(() => { autoCleanupInFlight.delete(owner); });
  autoCleanupInFlight.set(owner, pending);
  return pending;
}
