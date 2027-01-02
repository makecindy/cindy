import { checkReservation, forgetReservationRef, releaseCheckout, reserveCheckout } from './checkoutReservationCore.js';
import { awaitActiveWorktreeBaseRefresh } from './baseRefreshFence.js';
import { detectCwd } from './detectCwd.js';
export { detectCwd } from './detectCwd.js';

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';

import {
  blocksManagedWorktreeBranchNamespace,
  generateUniqueName,
  avoidCollision,
  getBranchName,
  getManagedWorktreeNameFromBranch,
  getManagedWorktreeReservedName,
  isManagedWorktreeBranchForName,
  validateWorktreeName,
} from './nameGenerator';
import { readAttachedWorktreeBranch } from './attachedBranch';
import { refreshSelectedDefaultSourceDetailed } from './freshBase';
import { classifyError, type ClassifyInput } from './errorClassifier';
import {
  gitExec,
  GitExecError,
  type GitExecOpts,
  globalSafeDirectoryLockPath,
  safeDirectorySpellings,
  withWorktreeGitAdmission,
} from './gitExec';
import { refreshWorktreePackIndex } from './worktreePackIndexCore';
import { gitPathOutput } from './gitPathOutput';
import { ensureManagedWorktreeExcluded } from './managedWorktreeExclude';
import {
  buildMultiboxAddArgs,
  buildMultiboxGitEnv,
  buildMultiboxRemoveArgs,
  logMultiboxAddResult,
  parseMultiboxAddResult,
  parseMultiboxProgressLine,
  probeMultiboxVersion,
  shouldUseMultibox,
  type MultiboxProgressUpdate,
} from './multibox';
import {
  applyWorktreeSparseProfile,
  listWorktreeSparseProfiles,
  resolveWorktreeSparseProfile,
  type ResolvedWorktreeSparseProfile,
} from './sparseProfiles';
import { isValidWorktreeSparseProfileId } from '../../shared/worktreeSparseProfile.js';
import { maybeTriggerMultiboxAutoUpdate } from './multiboxAutoUpdate';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { applyWorktreeIncludeFile, listChangedWorktreeIncludeFiles } from './includePatternsEngine';
import { hasKeepSentinel } from './safety';
import {
  inspectWorktreeStatus,
  isIncompleteCheckoutWorktreeDirty,
  isWorktreeDirty,
  listNonReproducibleIgnoredFiles,
} from './dirty';
import {
  inspectGitOperationState,
  inspectGitOperationStateInDir,
  resolveWorktreeGitDirFast,
  type GitOperationStateKind,
} from './conflictSnapshot';
import {
  OperationBudget, SnapshotOperationDeadlineError, assertGitDirectoryReady, operationWait, quarantineGitDirectory,
} from '../utils/operationBudget';
import type { WorktreeRemovalPreview } from '../../shared/worktreeRecycle';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { listRecycleRecords, readRecycleRecord, writeRecycleRecord } from './recycleJournal';
import { isPendingReservationRecycle } from './recycleRecordCore';
import { hasLiveSessionReference, loadLiveSessionPathKeys, pathKey } from './liveSessionRefs';
import { withWorktreeRestoreMutation } from './restoreLock';
import { worktreeManagerPorts } from './WorktreeManagerPorts.js';
import {
  _clearAllBackgroundCheckoutFailuresForTests,
  clearBackgroundCheckoutFailure,
  getBackgroundCheckoutFailure,
  recordBackgroundCheckoutFailure,
} from './backgroundCheckoutFailure';
import { removeWorktreeDependencyPrep, scheduleWorktreeDependencyPrep } from './dependencyPrepCore.js';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { canRetryLongPathCheckout, restoreMissingLongPaths } from './longPathCheckout';
import { withCheckoutIndex } from './checkoutIndexCore';
import { canRevalidateCheckoutTimeout, checkoutTimeoutHookFlag, isConfirmedCheckoutTimeout, revalidateCheckoutTimeout } from './checkoutTimeoutRecoveryCore';
import { withCheckoutQueue, withMultiboxHeavyOpQueue, withRepoWorktreeQueue } from './worktreeConcurrency';
import {
  acquireWorktreeRuntimeLease,
  reapAbandonedWorktreeRuntimeLeases,
  recordWorktreeRuntimeLeaseChild,
  reclaimOrphanedWorktreeRuntimeLeases,
  releaseWorktreeRuntimeLease,
} from './runtimeLeases';
import * as store from './worktreeStore.js';
import { createLogger } from '../logger';
import { getDbClient } from '../localDb/client/current';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  getManagedWorktreeBasePath,
  MANAGED_WORKTREE_DIR_NAME,
} from '../../shared/managedWorktreePaths';
import type { PrecreatedWorktreePreserveReason } from '../../shared/remotePrecreatedWorktreeLedger.js';

const log = createLogger('WorktreeManager');

import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  ListBranchesResp,
  WorktreeError,
  WorktreeMeta,
} from './types';

function classifyAny(err: unknown, classifyCheckoutHook = false): ClassifyInput {
  if (err instanceof GitExecError) {
    return {
      ...(classifyCheckoutHook ? { gitArgs: err.args } : {}),
      stderr: err.stderr,
      exitCode: err.exitCode,
      cause: err.cause ?? err,
      ...(err.timedOut ? { timedOut: true } : {}),
    };
  }
  if (err instanceof Error) {
    return {
      stderr: err.message,
      cause: err,
    };
  }
  return { stderr: String(err) };
}

function nowIso(): string {
  return new Date().toISOString();
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sameNormalizedPath(a: string, b: string): Promise<boolean> {
  const norm = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (norm(a) === norm(b)) return true;
  try {
    const [realA, realB] = await Promise.all([fs.realpath(a), fs.realpath(b)]);
    return norm(realA) === norm(realB);
  } catch {
    return false;
  }
}

const metadataOnlyWrite = { syncDb: false };

function clearQuarantinePath(meta: WorktreeMeta): WorktreeMeta {
  const next = { ...meta };
  delete next.quarantinePath;
  return next;
}

function isExpectedQuarantinePath(meta: WorktreeMeta, candidate: string): boolean {
  try {
    return path.resolve(candidate).startsWith(`${path.resolve(meta.path)}.xdt-removing-`);
  } catch {
    return false;
  }
}

function activeWorktreePath(meta: WorktreeMeta): string {
  return meta.quarantinePath ?? meta.path;
}

async function unsetSafeDirectoryEntriesLocked(targets: Iterable<string>): Promise<string[]> {
  const cleaned: string[] = [];
  for (const target of targets) {
    let failed = false;
    for (const spelling of safeDirectorySpellings(target)) {
      try {
        await gitExec([
          'config',
          '--global',
          '--unset-all',
          '--fixed-value',
          'safe.directory',
          spelling,
        ]);
      } catch (err) {
        if (err instanceof GitExecError && err.exitCode === 5) continue;
        failed = true;
        log.warn(
          `[worktree] remove safe.directory entry for ${spelling} failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    if (!failed) cleaned.push(target);
  }
  return cleaned;
}

async function resolveSafeDirectorySpellings(
  candidates: Iterable<string>,
  baseRepo: string,
): Promise<string[]> {
  const spellings = new Set<string>();
  let physicalBase: string | null = null;
  try {
    physicalBase = await fs.realpath(baseRepo);
  } catch {
    physicalBase = null;
  }
  for (const candidate of candidates) {
    for (const s of safeDirectorySpellings(candidate)) spellings.add(s);
    if (physicalBase) {
      const rel = path.relative(baseRepo, candidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        for (const s of safeDirectorySpellings(path.join(physicalBase, rel))) spellings.add(s);
      }
    }
  }
  return [...spellings];
}

export async function removeWorktreeSafeDirectory(
  baseRepo: string,
  ...paths: (string | null | undefined)[]
): Promise<void> {
  const candidates = new Set(
    paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
  );
  if (candidates.size === 0) return;

  const spellings = await resolveSafeDirectorySpellings(candidates, baseRepo);

  try {
    await store.addPendingSafeDirectoryCleanups(spellings);
  } catch (err) {
    log.warn(
      '[worktree] persist safe.directory cleanup intent failed:',
      err instanceof Error ? err.message : String(err),
    );
  }

  const cleaned = await withCrossProcessLock(
    globalSafeDirectoryLockPath(),
    { label: 'git-safe-directory', waitMs: 1_000 },
    async (status) => {
      if (!status.held) return [];
      return unsetSafeDirectoryEntriesLocked(spellings);
    },
  );

  if (cleaned.length > 0) {
    try {
      await store.removePendingSafeDirectoryCleanups(cleaned);
    } catch (err) {
      log.warn(
        '[worktree] remove cleaned safe.directory paths from store failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

async function computeInUseSafeDirectorySpellings(): Promise<Set<string>> {
  const inUse = new Set<string>();
  for (const meta of store.getAll()) {
    const candidates = [meta.path, meta.quarantinePath].filter(
      (p): p is string => typeof p === 'string' && p.length > 0,
    );
    if (candidates.length === 0) continue;
    for (const spelling of await resolveSafeDirectorySpellings(candidates, meta.baseRepo)) {
      inUse.add(spelling);
    }
  }
  return inUse;
}

export async function reconcilePendingSafeDirectoryCleanups(): Promise<void> {
  const pending = store.getPendingSafeDirectoryCleanups();
  if (pending.length === 0) return;

  const { cleaned, reclaimed } = await withCrossProcessLock(
    globalSafeDirectoryLockPath(),
    { label: 'git-safe-directory', waitMs: 1_000 },
    async (status) => {
      if (!status.held) return { cleaned: [] as string[], reclaimed: [] as string[] };
      const inUse = await computeInUseSafeDirectorySpellings();
      const targets = pending.filter((p) => !inUse.has(p));
      const reclaimedNow = pending.filter((p) => inUse.has(p));
      const cleanedNow = await unsetSafeDirectoryEntriesLocked(targets);
      return { cleaned: cleanedNow, reclaimed: reclaimedNow };
    },
  );

  if (reclaimed.length > 0) {
    log.info(
      '[worktree] drop stale safe.directory cleanups for re-created paths:',
      reclaimed.join(', '),
    );
    try {
      await store.removePendingSafeDirectoryCleanups(reclaimed);
    } catch (err) {
      log.warn(
        '[worktree] remove reclaimed safe.directory paths from store failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (cleaned.length > 0) {
    try {
      await store.removePendingSafeDirectoryCleanups(cleaned);
    } catch (err) {
      log.warn(
        '[worktree] remove cleaned safe.directory paths from store failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await fn();
    log.info(`[worktree:create] ${label} completed in ${Date.now() - startedAt}ms`);
    return result;
  } catch (err) {
    log.warn(
      `[worktree:create] ${label} failed after ${Date.now() - startedAt}ms:`,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

const precreatedWorktreeOperationQueues = new Map<string, Promise<void>>();
interface ActivePrecreatedCreate {
  controller: AbortController;
  owner: DataOwnerPushStamp;
  recoveryKey?: string;
  worktreePath?: string;
}
const activePrecreatedCreates = new Map<string, ActivePrecreatedCreate>();
const PRECREATED_QUEUE_WAIT_MS = 40_000;
const PRECREATED_CHECKOUT_WAIT_MS = 15_000;
const MIN_RECOVERY_KEY_LENGTH = 16;
const MAX_RECOVERY_KEY_LENGTH = 256;
const RECOVERY_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

async function awaitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  try {
    await Promise.race([
      promise.catch(() => undefined).then(() => { settled = true; }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return settled;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function matchesActivePrecreatedCreate(
  active: ActivePrecreatedCreate,
  locator: { path?: string; recoveryKey?: string },
): boolean {
  if (locator.recoveryKey !== undefined) {
    return active.recoveryKey !== undefined && active.recoveryKey === locator.recoveryKey;
  }
  if (locator.path !== undefined) {
    return (
      active.worktreePath !== undefined
      && path.resolve(active.worktreePath) === path.resolve(locator.path)
    );
  }
  return false;
}

function throwIfCreateAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Worktree creation aborted');
  }
}

async function isWorktreeDirectoryAbsentOnDisk(...candidates: Array<string | undefined>): Promise<boolean> {
  const unique = [...new Set(candidates.filter((p): p is string => typeof p === 'string' && p.length > 0))];
  if (unique.length === 0) return false;
  for (const candidate of unique) {
    try {
      await fs.lstat(candidate);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

async function withPrecreatedWorktreeOperationQueue<T>(
  sessionId: string,
  fn: () => Promise<T>,
  options?: { waitMs?: number; onWaitTimeout?: () => T; assertWriteAllowed?: () => void },
): Promise<T> {
  if (options?.waitMs !== undefined && options.onWaitTimeout) {
    const inFlight = precreatedWorktreeOperationQueues.get(sessionId);
    if (inFlight && !(await awaitBounded(inFlight, options.waitMs))) {
      return options.onWaitTimeout();
    }
  }
  const previous = precreatedWorktreeOperationQueues.get(sessionId) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const queued = previous.then(
    () => current,
    () => current,
  );
  options?.assertWriteAllowed?.();
  precreatedWorktreeOperationQueues.set(sessionId, queued);

  await previous.catch(() => {});
  try {
    return await worktreeManagerPorts().withPrecreatedSessionOperationLock(sessionId, fn, options?.assertWriteAllowed);
  } finally {
    releaseCurrent();
    if (precreatedWorktreeOperationQueues.get(sessionId) === queued) {
      precreatedWorktreeOperationQueues.delete(sessionId);
    }
  }
}

export async function listBranches(baseRepo: string, exec = gitExec): Promise<ListBranchesResp> {
  const { stdout } = await exec(['branch', '--format=%(refname:short)'], baseRepo);
  let branches = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (branches.some((branch) => branch.startsWith('heads/'))) {
    const { stdout: full } = await exec(['branch', '--format=%(refname)'], baseRepo);
    branches = full
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith('refs/heads/'))
      .map((s) => s.slice('refs/heads/'.length));
  }
  let current = '';
  try {
    const { stdout: cur } = await exec(['rev-parse', '--abbrev-ref', 'HEAD'], baseRepo);
    const branch = cur.trim();
    if (branch.startsWith('heads/')) {
      try {
        const { stdout: full } = await exec(['symbolic-ref', '--quiet', 'HEAD'], baseRepo);
        const ref = full.trim();
        current = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : branch;
      } catch {
        current = branch;
      }
    } else {
      current = branch;
    }
  } catch {
  }
  return { branches, current };
}

export { listWorktreeSparseProfiles };

export async function revParseCommit(repoDir: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${ref}^{commit}`], repoDir);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function verifyWorktreeSource(baseRepo: string, ref: string, signal?: AbortSignal) {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], baseRepo, { signal });
    throwIfCreateAborted(signal);
    return { ref, commit: stdout.trim() };
  } catch (error) {
    throwIfCreateAborted(signal);
    if (error instanceof GitExecError && error.exitCode === 1 && !error.timedOut && !error.aborted
      && !error.cleanupUnconfirmed && !error.stderr.trim() && !error.stdout.trim()) return null;
    throw error;
  }
}

async function resolveWorktreeSource(baseRepo: string, sourceBranch: string, signal?: AbortSignal) {
  if (!sourceBranch.startsWith('refs/') && sourceBranch !== 'HEAD' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sourceBranch)) {
    const localRef = `refs/heads/${sourceBranch}`;
    const local = await verifyWorktreeSource(baseRepo, localRef, signal);
    if (local) return local;
  }
  return verifyWorktreeSource(baseRepo, sourceBranch, signal);
}

interface WorktreeNameReadSources {
  exec: typeof gitExec;
  entries?: readonly WorktreeMeta[];
  recycleRecords?: typeof listRecycleRecords;
  ignoreGitErrors?: boolean;
}

async function getTakenNames(baseRepo: string, sources?: WorktreeNameReadSources): Promise<string[]> {
  const taken = new Set<string>();
  for (const meta of sources?.entries ?? store.getAll()) {
    if (meta.baseRepo === baseRepo || path.resolve(meta.baseRepo) === path.resolve(baseRepo)) {
      taken.add(meta.name);
    }
  }
  try {
    const resolvedBaseRepo = path.resolve(baseRepo);
    for (const record of await (sources?.recycleRecords ?? listRecycleRecords)()) {
      if (record.phase === 'restored' || record.meta.ephemeral) continue;
      if (record.meta.baseRepo !== baseRepo && path.resolve(record.meta.baseRepo) !== resolvedBaseRepo) continue;
      if (record.phase !== 'removed' || Boolean(record.snapshot && (record.archive || record.snapshot.untracked))) {
        taken.add(record.meta.name);
      }
    }
  } catch {
  }
  let branchesOutput: string;
  try {
    ({ stdout: branchesOutput } = await (sources?.exec ?? gitExec)(
      ['branch', '--all', '--format=%(refname)'],
      baseRepo,
    ));
  } catch (error) {
    if (sources && !sources.ignoreGitErrors) throw error;
    return [...taken];
  }
  const localRefPrefix = 'refs/heads/';
  const originRefPrefix = 'refs/remotes/origin/';
  for (const line of branchesOutput.split(/\r?\n/)) {
    const ref = line.trim();
    const isLocal = ref.startsWith(localRefPrefix);
    const isOriginTracking = ref.startsWith(originRefPrefix);
    if (!isLocal && !isOriginTracking) continue;

    const branch = ref.slice((isLocal ? localRefPrefix : originRefPrefix).length);
    const displayBranch = isLocal ? branch : `origin/${branch}`;
    if (isLocal && blocksManagedWorktreeBranchNamespace(branch)) {
      throw new Error(
        `无法创建 Cindy Worktree：分支 "${displayBranch}" 占用了 "cindy/*" 命名空间。请先重命名或删除该分支。`,
      );
    }
    const reservedName = isLocal
      ? getManagedWorktreeReservedName(branch)
      : getManagedWorktreeNameFromBranch(branch);
    if (reservedName) taken.add(reservedName);
  }
  return [...taken];
}

export async function suggestName(baseRepo: string, sources?: WorktreeNameReadSources): Promise<string> {
  const taken = await getTakenNames(baseRepo, sources);
  return generateUniqueName(taken);
}

export async function resolveAvailableWorktreeName(
  baseRepo: string,
  requestedName: string,
): Promise<string> {
  return avoidCollision(requestedName, await getTakenNames(baseRepo));
}

export function getForSession(sessionId: string): WorktreeMeta | null {
  return store.get(sessionId);
}

export function listAll(): WorktreeMeta[] {
  return store.getAll();
}

export function getMultiboxEnvForSession(sessionId: string): Record<string, string> | undefined {
  try {
    const env = store.get(sessionId)?.multiboxEnv;
    return env && Object.keys(env).length > 0 ? { ...env } : undefined;
  } catch {
    return undefined;
  }
}

export function getMultiboxEnvForWorkingDir(workingDir: string): Record<string, string> | undefined {
  if (!workingDir) return undefined;
  try {
    const norm = (p: string) => {
      const resolved = path.resolve(p);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const target = norm(workingDir);
    for (const meta of store.getAll()) {
      if (!meta.multiboxEnv || Object.keys(meta.multiboxEnv).length === 0) continue;
      const wt = norm(meta.path);
      if (target === wt || target.startsWith(`${wt}${path.sep}`)) {
        return { ...meta.multiboxEnv };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const STAGE_CHECKOUT_PATHS = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'AGENTS.override.md',
  '.claude',
  '.sivi',
  '.agents',
  '.codex',
  '.pi',
  '.mcp.json',
] as const;

async function hasInheritedSparseCheckout(
  baseRepo: string,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const config = ['config', '--get', '--bool', '--default', 'false', 'core.sparseCheckout'];
  const opts = { timeoutMs: CHECKOUT_TIMEOUT_MS, ...(signal ? { signal } : {}) };
  const base = await gitExec(config, baseRepo, opts);
  const enabled = base.stdout.trim();
  if (enabled === 'false') return false;
  if (enabled !== 'true') throw new Error('Could not determine sparse checkout configuration');

  const target = await gitExec(config, worktreePath, opts);
  if (target.stdout.trim() !== 'true') throw new Error('Git did not inherit the sparse checkout configuration');
  const patterns = await Promise.all([baseRepo, worktreePath].map(async (cwd) => {
    const { stdout } = await gitExec(['rev-parse', '--git-path', 'info/sparse-checkout'], cwd, opts);
    return fs.readFile(path.resolve(cwd, stdout.trimEnd()));
  }));
  if (!patterns[0].equals(patterns[1])) throw new Error('Git did not inherit the sparse checkout patterns');
  return true;
}

const CHECKOUT_TIMEOUT_MS = 120_000;
const BACKGROUND_FULL_CHECKOUT_TIMEOUT_MS = 300_000;

function parseCheckoutProgressLine(rawLine: string): MultiboxProgressUpdate | null {
  const match = /^(?:Updating files|Checking out files):\s*(\d{1,3})%\s*\((\d+)\/(\d+)\)(?:,\s*([\d.]+\s*(?:bytes|[KMGT]i?B|B)(?:\s*\|\s*[\d.]+\s*(?:bytes|[KMGT]i?B|B)\/s)?))?/.exec(rawLine.trim());
  if (!match) return null;
  const rawPercent = Number(match[1]);
  const filesDone = Number(match[2]);
  const filesTotal = Number(match[3]);
  if (!Number.isFinite(rawPercent) || rawPercent < 0 || rawPercent > 100
    || !Number.isFinite(filesDone) || !Number.isFinite(filesTotal) || filesTotal <= 0) return null;
  const bytesText = match[4]?.replace(/\s+/g, ' ').trim().slice(0, 48);
  return {
    phase: 'checkout',
    percent: Math.round(rawPercent),
    filesDone,
    filesTotal,
    ...(bytesText ? { bytesText } : {}),
  };
}

function checkoutProgressGitOptions(
  onProgress: ((progress: MultiboxProgressUpdate) => void) | undefined,
): Pick<GitExecOpts, 'onStderrLine'> {
  if (!onProgress) return {};
  return {
    onStderrLine: (line: string) => {
      const update = parseCheckoutProgressLine(line);
      if (update) onProgress(update);
    },
  };
}

async function hasPromisorRemote(baseRepo: string, signal?: AbortSignal): Promise<boolean> {
  const options = { signal, timeoutMs: CHECKOUT_TIMEOUT_MS, repairSafeDirectory: false };
  try {
    const { stdout } = await gitExec(
      ['config', '--name-only', '--get-regexp', '^(extensions[.]partialclone|remote[.].*[.]promisor)$'],
      baseRepo,
      options,
    );
    return Boolean(stdout.trim());
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1 && !error.aborted && !error.timedOut
      && !error.cleanupUnconfirmed && !error.stderr.trim()) return false;
    throw error;
  }
}

async function needsBatchCheckout(worktreePath: string, deadlineAtMs: number, signal?: AbortSignal): Promise<boolean> {
  const options = {
    signal,
    deadlineAtMs,
    repairSafeDirectory: false,
    extraEnv: { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  };
  try {
    const missing = await gitExec(['rev-list', '--objects', '--quiet', '--no-walk', '--missing=print', 'HEAD'], worktreePath, options);
    if (!missing.stdout.trim()) return false;
  } catch (error) {
    if (!(error instanceof GitExecError) || error.cause?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      || error.cleanupUnconfirmed || error.aborted || error.timedOut) throw error;
  }
  const { stdout } = await gitExec(['--list-cmds=builtins'], worktreePath, options);
  return stdout.split(/\r?\n/).includes('hook');
}

function checkoutPaths(worktreePath: string, paths: readonly string[], options: GitExecOpts) {
  const checkout = ['checkout', '--no-recurse-submodules', 'HEAD', '--', ...paths];
  return gitExec(checkout, worktreePath, {
    ...options,
    enableLongPaths: true,
  });
}

async function checkoutRemainingPaths(
  worktreePath: string,
  options: GitExecOpts,
  runHookSeparately = false,
  precheckedPaths: readonly string[] = [],
  backgroundCheckout?: { assertCurrent: () => void },
): Promise<void> {
  const splitHook = (runHookSeparately || precheckedPaths.length > 0)
    && (await gitExec(['--list-cmds=builtins'], worktreePath, options)).stdout.split(/\r?\n/).includes('hook');
  if (precheckedPaths.length > 0 && !splitHook) {
    const { stdout } = await gitExec(['ls-tree', '-z', '--name-only', 'HEAD'], worktreePath, options);
    if (stdout.split('\0').every(name => !name || precheckedPaths.includes(name))) return;
  }
  const materialize = async (gitOptions: GitExecOpts) => {
    if (precheckedPaths.length > 0 && !splitHook) {
      await checkoutPaths(worktreePath, ['.', ...precheckedPaths.map(name => `:(exclude)${name}`)], gitOptions);
    } else if (precheckedPaths.length > 0) {
      await gitExec(['read-tree', '-m', '-u', '-v', '--no-recurse-submodules', 'HEAD'], worktreePath, {
        ...gitOptions,
        enableLongPaths: true,
      });
    } else {
      const checkout = ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'];
      await gitExec(splitHook ? ['-c', 'core.hooksPath=.git', ...checkout] : checkout, worktreePath, {
        ...gitOptions,
        enableLongPaths: true,
      });
    }
  };
  if (backgroundCheckout && splitHook) await withCheckoutIndex(worktreePath, options, backgroundCheckout.assertCurrent, materialize);
  else await materialize(options);
  if (splitHook) {
    const { stdout } = await gitExec(['rev-parse', '--verify', 'HEAD'], worktreePath, options);
    const head = stdout.trim();
    const checkoutFlag = backgroundCheckout && precheckedPaths.length === 0 ? '1' : '0';
    const hookOptions = backgroundCheckout && precheckedPaths.length === 0 ? { ...options, enableLongPaths: true } : options;
    if (backgroundCheckout && precheckedPaths.length === 0) {
      try {
        await gitExec(['hook', 'run', '--ignore-missing', 'post-index-change', '--', '1', '0'], worktreePath, hookOptions);
      } catch (error) {
        if (!(error instanceof GitExecError) || error.exitCode === null || error.timedOut || error.aborted || error.cleanupUnconfirmed) throw error;
        log.warn('[worktree] post-index-change hook exited unsuccessfully:', error.exitCode);
      }
    }
    await gitExec(['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, checkoutFlag], worktreePath, hookOptions);
  }
}

async function stageCheckout(
  worktreePath: string,
  onCheckoutChildSpawn: (pid: number) => void,
  signal: AbortSignal,
  requireSelectiveCheckout: () => boolean,
  onQueueWaitStart: () => void,
  onProgress?: (progress: MultiboxProgressUpdate) => void,
  assertCurrent: () => void = () => {},
): Promise<{ fullCheckoutPromise: Promise<void> }> {
  const t0 = Date.now();
  throwIfCreateAborted(signal);

  let existingPaths: string[] = [];
  let selectiveCheckoutError: unknown;
  try {
    const { stdout } = await gitExec(
      ['ls-tree', '--name-only', 'HEAD', '--', ...STAGE_CHECKOUT_PATHS],
      worktreePath,
      { timeoutMs: CHECKOUT_TIMEOUT_MS, onSpawn: onCheckoutChildSpawn, ...(signal ? { signal } : {}) },
    );
    existingPaths = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch (err) {
    throwIfCreateAborted(signal);
    if (requireSelectiveCheckout()) throw err;
    log.warn(
      `[stageCheckout] ls-tree failed for ${worktreePath}, skipping selective checkout:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  throwIfCreateAborted(signal);
  if (existingPaths.length > 0) {
    try {
      await withCheckoutQueue(() => checkoutPaths(worktreePath, existingPaths, {
        disableAutoMaintenance: true,
        idleTimeoutMs: CHECKOUT_TIMEOUT_MS,
        extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
        onSpawn: onCheckoutChildSpawn,
        ...(signal ? { signal } : {}),
      }), signal, onQueueWaitStart);
      log.info(
        `[stageCheckout] selective checkout done in ${Date.now() - t0}ms (${existingPaths.length} paths)`,
      );
    } catch (err) {
      if (err instanceof GitExecError && err.cleanupUnconfirmed) throw err;
      throwIfCreateAborted(signal);
      if (requireSelectiveCheckout()) throw err;
      selectiveCheckoutError = err;
      log.warn(
        `[stageCheckout] selective checkout failed for ${worktreePath}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  throwIfCreateAborted(signal);
  const bgT0 = Date.now();
  const fullCheckoutPromise = withCheckoutQueue(() => selectiveCheckoutError
    ? Promise.reject(selectiveCheckoutError)
    : checkoutRemainingPaths(
      worktreePath,
      {
        disableAutoMaintenance: true,
        idleTimeoutMs: BACKGROUND_FULL_CHECKOUT_TIMEOUT_MS,
        extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
        onSpawn: onCheckoutChildSpawn,
        ...(signal ? { signal } : {}),
        ...checkoutProgressGitOptions(onProgress),
      },
      true,
      existingPaths,
      { assertCurrent },
    ), signal, onQueueWaitStart)
    .then(() => {
      log.info(
        `[stageCheckout] background full checkout done for ${worktreePath} in ${Date.now() - bgT0}ms`,
      );
    })
    .catch((err: unknown) => {
      log.warn(
        `[stageCheckout] background full checkout failed for ${worktreePath}:`,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    });

  return { fullCheckoutPromise };
}

interface CreatedSnapshot {
  reservationSessionId?: string;
  releasedReservation?: WorktreeMeta;
  parentEnsured?: string;
  worktreeAdded?: { path: string; baseRepo: string; multibox?: boolean };
  createdBranch?: CreatedBranchOrigin;
  backgroundCheckout?: Promise<void>;
  backgroundCheckoutAbort?: AbortController;
  checkoutIncomplete?: boolean;
  worktreeAddIncomplete?: boolean;
  checkoutCleanupUnconfirmed?: boolean;
  pendingReceipt?: { sessionId: string; generation: string; path: string; branch: CreatedBranchOrigin };
}

function recordIncompleteWorktreeCreate(
  snap: CreatedSnapshot,
  pathPreexisted: boolean,
  worktreePath: string,
  baseRepo: string,
  multibox: boolean,
  branchOrigin?: CreatedBranchOrigin,
): void {
  if (!pathPreexisted) {
    snap.worktreeAdded = { path: worktreePath, baseRepo, multibox };
    snap.checkoutIncomplete = true;
    snap.worktreeAddIncomplete = true;
  }
  if (branchOrigin && !branchOrigin.preexisted) {
    snap.createdBranch = branchOrigin;
  }
}

async function restoreReleasedReservation(
  snap: CreatedSnapshot,
  rolledBack: boolean,
  assertWriteAllowed?: () => void,
): Promise<void> {
  const reservation = snap.releasedReservation;
  if (!reservation || !rolledBack) return;
  try {
    await restoreReservation(reservation, () => assertWriteAllowed?.());
  } catch (err) {
    log.warn(
      `[worktree:create] failed to restore reservation for ${reservation.path}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function isRegisteredWorktreePath(baseRepo: string, worktreePath: string): Promise<boolean> {
  const { stdout } = await gitExec(['worktree', 'list', '--porcelain', '-z'], baseRepo);
  for (const field of stdout.split('\0')) {
    if (!field.startsWith('worktree ')) continue;
    const candidate = field.slice('worktree '.length);
    if (candidate && (await sameNormalizedPath(candidate, worktreePath))) {
      return true;
    }
  }
  return false;
}

async function rollbackPartialCreate(snap: CreatedSnapshot, assertWriteAllowed?: () => void): Promise<boolean> {
  snap.backgroundCheckoutAbort?.abort();
  await snap.backgroundCheckout?.catch(() => undefined);
  if (!snap.worktreeAdded && !snap.createdBranch) return true;
  if (snap.checkoutCleanupUnconfirmed) return false;
  const ownSessionId = snap.pendingReceipt?.sessionId ?? snap.reservationSessionId;
  const readLiveKeys = () => loadLiveSessionPathKeys(ownSessionId ? { excludeSessionId: ownSessionId } : {});
  let removed = true;
  if (snap.worktreeAdded) {
    const { path: wp, baseRepo, multibox } = snap.worktreeAdded;
    try {
      removed = await withWorktreeResourceLock(wp, async () => {
        if (hasKeepSentinel(wp) || hasLiveSessionReference({ path: wp }, await readLiveKeys())) return false;
        const rollbackBranch = snap.pendingReceipt?.branch ?? snap.createdBranch;
        if (rollbackBranch && !(await readRecoverableCreatedBranchTip(rollbackBranch)).safe) return false;
        if (rollbackBranch?.sourceRef && await readAttachedWorktreeBranch(wp) !== rollbackBranch.branch) return false;
        if (multibox && snap.checkoutIncomplete) {
          const dirExists = await pathExists(wp);
          const registered = await isRegisteredWorktreePath(baseRepo, wp);
          if (!dirExists && !registered) return true;
          if (registered) {
            try {
              await gitExec(
                buildMultiboxRemoveArgs(wp, { force: true }),
                baseRepo,
                { extraEnv: buildMultiboxGitEnv() },
              );
            } catch {
              await gitExec(['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', wp], baseRepo);
            }
          }
          if (await pathExists(wp)) {
            if (hasKeepSentinel(wp) || hasLiveSessionReference({ path: wp }, await readLiveKeys())) return false;
            await fs.rm(wp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          }
          return !(await pathExists(wp));
        }
        if (!multibox && snap.checkoutIncomplete) {
          if (snap.worktreeAddIncomplete) {
            return await cleanupIncompleteWorktreeTarget(baseRepo, wp, assertWriteAllowed);
          }
          if ((await listNonReproducibleIgnoredFiles(baseRepo, wp)).length > 0) return false;
          if (await isIncompleteCheckoutWorktreeDirty(wp, assertWriteAllowed)) return false;
          const quarantinePath = `${wp}.xdt-removing-${randomUUID()}`;
          await gitExec(['worktree', 'move', wp, quarantinePath], baseRepo);
          const restoreQuarantine = async (): Promise<void> => {
            try {
              await gitExec(['worktree', 'move', quarantinePath, wp], baseRepo);
            } catch (restoreErr) {
              log.warn(
                `[worktree] failed to restore quarantined rollback worktree ${quarantinePath}:`,
                restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
              );
            }
          };
          try {
            const liveKeys = await readLiveKeys();
            if (
              hasKeepSentinel(quarantinePath)
              || hasLiveSessionReference({ path: wp, quarantinePath }, liveKeys)
              || (await listNonReproducibleIgnoredFiles(baseRepo, quarantinePath)).length > 0
              || (await isIncompleteCheckoutWorktreeDirty(quarantinePath, assertWriteAllowed))
            ) {
              await restoreQuarantine();
              return false;
            }
            await gitExec(['worktree', 'remove', '--force', quarantinePath], baseRepo, { enableLongPaths: true });
            return true;
          } catch (quarantineErr) {
            log.warn(
              `[worktree] rollback quarantined remove failed for ${quarantinePath}:`,
              quarantineErr instanceof Error ? quarantineErr.message : String(quarantineErr),
            );
            await restoreQuarantine();
            return false;
          }
        }
        if (multibox) {
          await reapAbandonedWorktreeRuntimeLeases(wp, assertWriteAllowed);
          await gitExec(buildMultiboxRemoveArgs(wp), baseRepo, { extraEnv: buildMultiboxGitEnv() });
        } else {
          await gitExec(['worktree', 'remove', wp], baseRepo);
        }
        return true;
      }, undefined, assertWriteAllowed);
    } catch (err) {
      log.warn(
        `[worktree] rollback git worktree remove failed for ${wp}:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }
  if (removed && !snap.pendingReceipt && snap.createdBranch) {
    try {
      if (!(await withdrawCreatedBranch(snap.createdBranch))) removed = false;
    } catch (err) {
      log.warn(
        `[worktree] rollback branch cleanup failed for ${snap.createdBranch.branch}:`,
        err instanceof Error ? err.message : String(err),
      );
      removed = false;
    }
  }
  return removed;
}

function activationBranchOrigin(current: WorktreeMeta): CreatedBranchOrigin {
  return {
    baseRepo: current.baseRepo,
    branch: current.branch,
    preexisted: false,
    sourceCommit: current.pendingCommit ?? null,
  };
}

async function readRecoverableCreatedBranchTip(
  origin: CreatedBranchOrigin,
): Promise<{ safe: boolean; tip: string | null }> {
  const tip = await readLocalBranchTip(origin.baseRepo, origin.branch);
  if (!tip || origin.preexisted) return { safe: true, tip };
  return { safe: tip === origin.sourceCommit, tip };
}

async function deleteUnclaimedBranch(baseRepo: string, branch: string, expectedTip: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const { stdout } = await gitExec([
    'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)', ref,
  ], baseRepo);
  if (stdout.trimEnd() !== `${ref}\0${expectedTip}\0\0`) return false;
  await gitExec(['update-ref', '-d', ref, expectedTip, '--no-deref'], baseRepo);
  return true;
}

async function withdrawUnclaimedBranch(origin: CreatedBranchOrigin): Promise<boolean> {
  const { safe, tip } = await readRecoverableCreatedBranchTip(origin);
  if (!tip || origin.preexisted) return true;
  if (!safe || !(await deleteUnclaimedBranch(origin.baseRepo, origin.branch, tip))) return false;
  return (await readLocalBranchTip(origin.baseRepo, origin.branch)) === null;
}

async function assertActivationBranchRecoverable(current: WorktreeMeta): Promise<void> {
  const { safe, tip } = await readRecoverableCreatedBranchTip(activationBranchOrigin(current));
  if (!tip) return;
  if (!current.activatingBranch || !safe) {
    throw new Error('The reserved branch is in use');
  }
}

async function withdrawActivationBranchIfRecoverable(current: WorktreeMeta): Promise<void> {
  if (!(await readLocalBranchTip(current.baseRepo, current.branch))) return;
  await assertActivationBranchRecoverable(current);
  const pathSafeForWithdraw = !(await pathExists(current.path)) || (await isValidReservation(current));
  if (
    pathSafeForWithdraw
    && !(await isRegisteredWorktreePath(current.baseRepo, current.path))
    && (await withdrawCreatedBranch(activationBranchOrigin(current)))
  ) {
    return;
  }
  throw new Error('The reserved branch is in use');
}

async function readLocalBranchTip(baseRepo: string, branch: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], baseRepo);
    return stdout.trim() || null;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1 && !error.stdout.trim()) return null;
    throw error;
  }
}

interface CreatedBranchOrigin {
  baseRepo: string;
  branch: string;
  preexisted: boolean;
  sourceCommit: string | null;
  sourceRef?: string;
}

async function withdrawCreatedBranch(origin: CreatedBranchOrigin): Promise<boolean> {
  if (!origin.sourceRef) return withdrawUnclaimedBranch(origin);
  const { safe, tip } = await readRecoverableCreatedBranchTip(origin);
  if (!tip || origin.preexisted) return true;
  if (!safe) return false;
  const ref = `refs/heads/${origin.branch}`;
  if (origin.sourceRef) {
    if ((await verifyWorktreeSource(origin.baseRepo, origin.sourceRef))?.commit !== tip) return false;
    const { stdout } = await gitExec(['for-each-ref', '--format=%(refname) %(objectname) %(symref) %(worktreepath)', ref], origin.baseRepo);
    if (stdout.trimEnd() !== `${ref} ${tip}`) return false;
  }
  await gitExec(['update-ref', '-d', ref, tip, '--no-deref'], origin.baseRepo);
  return (await readLocalBranchTip(origin.baseRepo, origin.branch)) === null;
}

async function settleFailedCreate(
  snap: CreatedSnapshot,
  failure: Extract<CreateWorktreeResp, { ok: false }>,
  rolledBack: boolean,
  assertWriteAllowed?: () => void,
  onRollbackConfirmed?: () => void,
): Promise<CreateWorktreeResp> {
  const receipt = snap.pendingReceipt;
  if (!receipt) return failure;
  const isPending = () => store.getForRead(receipt.sessionId)?.generation === receipt.generation;
  if (!isPending()) return failure;
  try {
    const cleared = rolledBack && (!onRollbackConfirmed || !snap.checkoutCleanupUnconfirmed) && await withWorktreeResourceLock(receipt.path, async () => {
      if (!(await isWorktreeDirectoryAbsentOnDisk(receipt.path))
        || (onRollbackConfirmed && await isRegisteredWorktreePath(receipt.branch.baseRepo, receipt.path))
        || !(await withdrawCreatedBranch(receipt.branch))) {
        return false;
      }
      await store.del(receipt.sessionId, receipt, undefined, assertWriteAllowed);
      return !isPending();
    }, undefined, assertWriteAllowed);
    if (cleared) {
      onRollbackConfirmed?.();
      return failure;
    }
  } catch (error) {
    log.warn(
      `[worktree:create] kept the pending receipt for ${receipt.path}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
  const kept = store.getForRead(receipt.sessionId);
  return kept?.generation === receipt.generation ? { ...failure, recoverable: true, meta: kept } : failure;
}

function scopesCreateReceipt(options: CreateWorktreeOptions | undefined, owner: DataOwnerPushStamp): boolean {
  return Boolean(options?.assertWriteAllowed && options?.awaitFullCheckout && owner.dataOwnerId);
}

function withUnsettledCreateReceipt(
  sessionId: string,
  owner: DataOwnerPushStamp,
  recoveryKey: string | undefined,
  failure: Extract<CreateWorktreeResp, { ok: false }>,
): CreateWorktreeResp {
  if (!recoveryKey || failure.recoverable) return failure;
  const kept = store.getForRead(sessionId);
  return kept?.ownerStamp?.dataOwnerId === owner.dataOwnerId && kept.recoveryKey === recoveryKey
    ? { ...failure, recoverable: true, meta: kept }
    : failure;
}

async function failedCreateResidueGeneration(
  meta: WorktreeMeta,
  ownerId: string,
  recoveryKey: string | undefined,
): Promise<string | null> {
  if (!meta.generation || !meta.backgroundCheckoutPending || meta.ownerStamp?.dataOwnerId !== ownerId
    || meta.recoveryKey !== recoveryKey || meta.quarantinePath || meta.pendingSessionTransfer
    || activeBackgroundCheckouts.has(meta.sessionId)) {
    return null;
  }
  return (await isWorktreeDirectoryAbsentOnDisk(meta.path)) ? meta.generation : null;
}

const CLAUDE_COPY_EXCLUDED_TOP_LEVEL_DIRS = new Set(['worktrees']);

export interface CopyClaudeSiviDirsOptions {
  overwriteExisting?: boolean;
  assertWriteAllowed?: () => void;
}

interface CopyDirOptions extends CopyClaudeSiviDirsOptions {
  excludeTopLevelDirs?: ReadonlySet<string>;
  skipRepoRelPaths?: ReadonlySet<string>;
  repoRoot?: string;
}

function shouldCopyPath(srcRoot: string, srcPath: string, opts?: CopyDirOptions): boolean {
  const excluded = opts?.excludeTopLevelDirs;
  if (!excluded || excluded.size === 0) return true;

  const rel = path.relative(srcRoot, srcPath);
  if (!rel) return true;

  const [topLevel] = rel.split(path.sep);
  return !excluded.has(topLevel);
}

async function isDirectorySymlinkTarget(
  srcPath: string,
  destPath: string,
  linkTarget: string,
): Promise<boolean> {
  const srcTarget = await fs.stat(srcPath).catch(() => undefined);
  if (srcTarget) return srcTarget.isDirectory();
  const destTarget = await fs
    .stat(path.resolve(path.dirname(destPath), linkTarget))
    .catch(() => undefined);
  if (destTarget) return destTarget.isDirectory();
  return /[\\/]$/.test(linkTarget);
}

async function createCopiedSymlink(
  linkTarget: string,
  destPath: string,
  srcPath: string,
): Promise<void> {
  if (process.platform !== 'win32') {
    await fs.symlink(linkTarget, destPath);
    return;
  }
  if (await isDirectorySymlinkTarget(srcPath, destPath, linkTarget)) {
    await fs.symlink(linkTarget, destPath, 'junction');
    return;
  }
  await fs.symlink(linkTarget, destPath, 'file');
}

async function copyRelocatedSymlink(
  srcPath: string,
  destPath: string,
  repoRoot: string,
  assertWriteAllowed?: () => void,
): Promise<boolean> {
  const target = await fs.readlink(srcPath);
  if (path.isAbsolute(target)) return false;

  const srcParent = path.dirname(srcPath);
  const destParent = path.dirname(destPath);
  const resolvedTarget = path.resolve(srcParent, target);
  const repoRelativeTarget = path.relative(repoRoot, resolvedTarget);
  const outsideRepo =
    repoRelativeTarget === '..' ||
    repoRelativeTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(repoRelativeTarget);
  const copiedTarget = outsideRepo ? resolvedTarget : path.relative(srcParent, resolvedTarget) || '.';
  if (!outsideRepo && path.resolve(destParent, target) === path.resolve(destParent, copiedTarget)) {
    return false;
  }

  const existing = await fs.lstat(destPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing?.isSymbolicLink()) {
    if ((await fs.readlink(destPath)) === copiedTarget) return true;
    assertWriteAllowed?.();
    await fs.unlink(destPath);
  }
  if (!existing) {
    assertWriteAllowed?.();
    await fs.mkdir(destParent, { recursive: true });
  }
  assertWriteAllowed?.();
  await createCopiedSymlink(copiedTarget, destPath, srcPath);
  return true;
}

export async function copyDirIfExists(
  src: string,
  dest: string,
  opts?: CopyDirOptions,
): Promise<void> {
  try {
    const stat = await (opts?.assertWriteAllowed ? fs.lstat(src) : fs.stat(src));
    if (!stat.isDirectory()) return;
  } catch {
    return;
  }
  let skipAncestorDirs: Set<string> | undefined;
  if (opts?.skipRepoRelPaths && opts.skipRepoRelPaths.size > 0) {
    skipAncestorDirs = new Set<string>();
    for (const protectedPath of opts.skipRepoRelPaths) {
      let slash = protectedPath.indexOf('/');
      while (slash !== -1) {
        skipAncestorDirs.add(protectedPath.slice(0, slash));
        slash = protectedPath.indexOf('/', slash + 1);
      }
    }
  }
  const filter = async (srcPath: string, destPath: string) => {
      if (!shouldCopyPath(src, srcPath, opts)) return false;
      let srcStat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
      if (opts?.skipRepoRelPaths && opts.repoRoot) {
        const rel = path.relative(opts.repoRoot, srcPath).split(path.sep).join('/');
        if (opts.skipRepoRelPaths.has(rel)) return false;
        if (skipAncestorDirs?.has(rel)) {
          srcStat = await fs.lstat(srcPath);
          if (!srcStat.isDirectory()) return false;
        }
      }
      if (!opts?.repoRoot && opts?.overwriteExisting !== false) return true;
      srcStat ??= await fs.lstat(srcPath);
      if (srcStat.isDirectory()) return true;
      if (opts?.overwriteExisting === false) {
        const exists = await fs.lstat(destPath).then(() => true, () => false);
        if (exists) return false;
      }
      if (opts?.repoRoot && srcStat.isSymbolicLink()) {
        return !(await copyRelocatedSymlink(srcPath, destPath, opts.repoRoot, opts.assertWriteAllowed));
      }
      return true;
  };
  const assertWrite = opts?.assertWriteAllowed;
  if (!assertWrite) {
    await fs.cp(src, dest, {
      recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: false, force: true, filter,
    });
    return;
  }
  const copy = async (source: string, target: string): Promise<void> => {
    const stat = await fs.lstat(source);
    if (!(await filter(source, target))) return;
    const prior = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat.isDirectory()) {
      if (prior && !prior.isDirectory()) throw new Error('Worktree destination is not a directory');
      if (!prior) {
        assertWrite();
        await fs.mkdir(target, { mode: stat.mode });
      }
      for (const entry of await fs.readdir(source)) await copy(path.join(source, entry), path.join(target, entry));
    } else if (stat.isSymbolicLink() || stat.isFile()) {
      if (prior && !prior.isFile() && !prior.isSymbolicLink()) throw new Error('Worktree destination is not a file');
      if (prior?.isSymbolicLink() || (stat.isSymbolicLink() && prior)) {
        assertWrite();
        await fs.unlink(target);
      }
      if (stat.isSymbolicLink()) {
        const link = await fs.readlink(source);
        assertWrite();
        await createCopiedSymlink(link, target, source);
      } else {
        assertWrite();
        await fs.copyFile(source, target);
      }
    }
  };
  await copy(src, dest);
}

async function listProtectedClaudeSiviPaths(
  baseRepo: string,
  worktreePath: string,
): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  try {
    const { stdout } = await gitExec(['ls-files', '-z', '--', '.claude', '.sivi'], baseRepo);
    for (const p of stdout.split('\0')) if (p) out.add(p);
  } catch {
  }
  try {
    const { stdout } = await gitExec(
      ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', '.claude', '.sivi'],
      worktreePath,
    );
    for (const p of stdout.split('\0')) if (p) out.add(p);
  } catch {
  }
  return out;
}

export function buildWorktreeAddArgs(
  branch: string,
  worktreePath: string,
  sourceBranch: string,
): string[] {
  return [
    '-c',
    'core.longpaths=true',
    'worktree',
    'add',
    '--no-checkout',
    '--no-track',
    '-b',
    branch,
    worktreePath,
    sourceBranch,
  ];
}

export async function copyClaudeSiviDirs(
  baseRepo: string,
  worktreePath: string,
  options: CopyClaudeSiviDirsOptions = {},
): Promise<void> {
  if (!(await pathExists(path.join(baseRepo, '.claude'))) && !(await pathExists(path.join(baseRepo, '.sivi')))) return;
  const tracked = await listProtectedClaudeSiviPaths(baseRepo, worktreePath);
  await copyDirIfExists(path.join(baseRepo, '.claude'), path.join(worktreePath, '.claude'), {
    excludeTopLevelDirs: CLAUDE_COPY_EXCLUDED_TOP_LEVEL_DIRS,
    overwriteExisting: options.overwriteExisting,
    assertWriteAllowed: options.assertWriteAllowed,
    skipRepoRelPaths: tracked,
    repoRoot: baseRepo,
  });
  await copyDirIfExists(path.join(baseRepo, '.sivi'), path.join(worktreePath, '.sivi'), {
    overwriteExisting: options.overwriteExisting,
    assertWriteAllowed: options.assertWriteAllowed,
    skipRepoRelPaths: tracked,
    repoRoot: baseRepo,
  });
}

interface ActiveBackgroundCheckout {
  controller: AbortController;
  path: string;
  promise: Promise<void>;
  done: Promise<void>;
}

interface ActiveBackgroundCheckoutRetry {
  path: string;
  done: Promise<void>;
  outcome: 'pending' | 'succeeded' | 'failed' | 'aborted';
  error?: unknown;
}

const activeBackgroundCheckouts = new Map<string, ActiveBackgroundCheckout>();
const activeBackgroundCheckoutRetries = new Map<string, ActiveBackgroundCheckoutRetry>();

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

async function awaitWithAbortSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise;
    return;
  }
  if (signal.aborted) throw createAbortError(signal.reason);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(createAbortError(signal.reason));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function hasActiveBackgroundCheckout(sessionId: string): boolean {
  return activeBackgroundCheckouts.has(sessionId) || activeBackgroundCheckoutRetries.has(sessionId);
}

export async function awaitBackgroundCheckout(sessionId: string): Promise<void> {
  await activeBackgroundCheckouts.get(sessionId)?.done;
  await activeBackgroundCheckoutRetries.get(sessionId)?.done;
}

async function retryBackgroundCheckout(
  meta: WorktreeMeta,
  signal: AbortSignal | undefined,
  options: { assertWriteAllowed?: () => void },
): Promise<boolean> {
  const owner = store.captureOwnerStamp();
  if (meta.ownerStamp && meta.ownerStamp.dataOwnerId !== owner.dataOwnerId) return false;
  const assertOwnerAndMeta = () => {
    options.assertWriteAllowed?.();
    const current = store.captureOwnerStamp();
    if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
      throw new Error('Worktree owner changed before background checkout retry');
    }
    const latest = readAfterWait(meta.sessionId, options);
    if (!latest || latest.generation !== meta.generation || latest.path !== meta.path || latest.branch !== meta.branch
      || latest.baseRepo !== meta.baseRepo || latest.ownerStamp?.dataOwnerId !== meta.ownerStamp?.dataOwnerId) {
      throw new Error('Worktree generation changed before background checkout retry');
    }
  };
  const assertCurrent = () => {
    signal?.throwIfAborted();
    assertOwnerAndMeta();
  };
  return withWorktreeResourceLock(meta.path, async () => {
    const latest = readAfterWait(meta.sessionId, options);
    if (!latest || latest.generation !== meta.generation || latest.path !== meta.path || latest.branch !== meta.branch
      || latest.baseRepo !== meta.baseRepo || latest.ownerStamp?.dataOwnerId !== meta.ownerStamp?.dataOwnerId) return false;
    if (!latest.backgroundCheckoutPending) return true;
    const generation = latest.generation;
    const failure = getBackgroundCheckoutFailure(meta.sessionId);
    const timeoutRecovery = canRevalidateCheckoutTimeout(latest, failure);
    if (latest.checkoutTimeoutRecovery && !timeoutRecovery) return false;
    if (!generation || (!timeoutRecovery && !canRetryLongPathCheckout(latest, failure))) return false;
    assertGitDirectoryReady(meta.path);
    const lease = await acquireWorktreeRuntimeLease('checkout:' + meta.sessionId, meta.path, assertCurrent);
    if (!lease) return false;
    let release = true;
    let timeoutRetryMarked = false;
    const publish = (next: WorktreeMeta) => store.set(meta.sessionId, next, assertCurrent, {
      owner, expectedGeneration: generation, syncDb: false, assertWriteAllowed: assertCurrent,
    });
    const rollbackTimeoutRetry = () => store.set(meta.sessionId, latest, assertOwnerAndMeta, {
      owner, expectedGeneration: generation, syncDb: false, assertWriteAllowed: assertOwnerAndMeta,
    });
    try {
      const checkoutFlag = checkoutTimeoutHookFlag(latest, failure);
      if (timeoutRecovery) {
        await publish({ ...latest, checkoutTimeoutRecovery: { generation, head: latest.checkoutTimeoutRecovery?.head, checkoutFlag, retryBlocked: true } });
        timeoutRetryMarked = true;
      }
      const gitOptions = {
        signal, assertBeforeSpawn: assertCurrent, onSpawn: (pid: number) => recordWorktreeRuntimeLeaseChild(lease, pid),
        ...(timeoutRecovery ? { deadlineAtMs: performance.now() + BACKGROUND_FULL_CHECKOUT_TIMEOUT_MS } : {}),
      };
      const restored = await withCheckoutQueue(() => timeoutRecovery
        ? revalidateCheckoutTimeout(latest, gitOptions, checkoutFlag)
        : restoreMissingLongPaths(latest, gitOptions, head => publish({ ...latest, longPathRecovery: { generation, head } })), signal);
      if (!restored) {
        if (timeoutRetryMarked) await rollbackTimeoutRetry();
        return false;
      }
      assertCurrent();
      const next = { ...latest };
      delete next.backgroundCheckoutPending;
      delete next.longPathRecovery;
      delete next.checkoutTimeoutRecovery;
      await publish(next);
      clearBackgroundCheckoutFailure(meta.sessionId);
      return true;
    } catch (error) {
      if (error instanceof GitExecError && error.cleanupUnconfirmed) {
        release = false;
        quarantineGitDirectory(meta.path);
        recordBackgroundCheckoutFailure(meta.sessionId, error);
      } else if (timeoutRetryMarked) await rollbackTimeoutRetry();
      throw error;
    } finally {
      if (release) await releaseWorktreeRuntimeLease(lease);
    }
  }, signal, assertCurrent);
}

export async function ensureBackgroundCheckoutReady(
  sessionId: string,
  signal?: AbortSignal,
  readOptions: { assertWriteAllowed?: () => void; localTurnDir?: string } = {},
): Promise<void> {
  for (;;) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    const active = activeBackgroundCheckouts.get(sessionId);
    if (active) {
      if (readOptions.localTurnDir) {
        const root = pathKey(active.path);
        if (root && readOptions.localTurnDir !== root && !readOptions.localTurnDir.startsWith(root + path.sep)) {
          await awaitActiveWorktreeBaseRefresh({ workDir: readOptions.localTurnDir }, signal);
          return;
        }
      }
      await awaitWithAbortSignal(active.promise, signal);
      await awaitActiveWorktreeBaseRefresh({ sessionId, workDir: readOptions.localTurnDir ?? active.path }, signal);
      return;
    }
    const inFlightRetry = activeBackgroundCheckoutRetries.get(sessionId);
    if (inFlightRetry) {
      if (readOptions.localTurnDir) {
        const root = pathKey(inFlightRetry.path);
        if (root && readOptions.localTurnDir !== root && !readOptions.localTurnDir.startsWith(root + path.sep)) {
          await awaitActiveWorktreeBaseRefresh({ workDir: readOptions.localTurnDir }, signal);
          return;
        }
      }
      await awaitWithAbortSignal(inFlightRetry.done, signal);
      if (inFlightRetry.outcome === 'failed') {
        const latestMeta = readAfterWait(sessionId, readOptions);
        if (inFlightRetry.error instanceof GitExecError) throw inFlightRetry.error;
        const latestFailure = getBackgroundCheckoutFailure(sessionId);
        if (latestFailure) throw latestFailure;
        if (latestMeta?.backgroundCheckoutPending) {
          throw new Error(
            `Worktree background checkout for session ${sessionId} did not complete; refusing to run against an incomplete tree`,
          );
        }
        await awaitActiveWorktreeBaseRefresh({ sessionId, workDir: readOptions.localTurnDir ?? latestMeta?.path }, signal);
        return;
      }
      continue;
    }
    const meta = readAfterWait(sessionId, readOptions);
    if (readOptions.localTurnDir) {
      const root = pathKey(meta?.path);
      if (root && readOptions.localTurnDir !== root && !readOptions.localTurnDir.startsWith(root + path.sep)) {
        await awaitActiveWorktreeBaseRefresh({ workDir: readOptions.localTurnDir }, signal);
        return;
      }
    }
    const priorFailure = getBackgroundCheckoutFailure(sessionId);
    if (meta?.backgroundCheckoutPending && meta.sessionId === sessionId
      && (canRetryLongPathCheckout(meta, priorFailure) || canRevalidateCheckoutTimeout(meta, priorFailure))) {
      const entry: ActiveBackgroundCheckoutRetry = {
        path: meta.path,
        done: Promise.resolve(),
        outcome: 'pending',
      };
      const run = retryBackgroundCheckout(meta, signal, readOptions);
      const finishRetry = (outcome: ActiveBackgroundCheckoutRetry['outcome'], error?: unknown) => {
        entry.outcome = outcome;
        entry.error = error;
        if (activeBackgroundCheckoutRetries.get(sessionId) === entry) {
          activeBackgroundCheckoutRetries.delete(sessionId);
        }
      };
      entry.done = run.then(
        (restored) => finishRetry(restored ? 'succeeded' : 'failed'),
        (error) => finishRetry(signal?.aborted ? 'aborted' : 'failed', error),
      );
      activeBackgroundCheckoutRetries.set(sessionId, entry);
      if (await run) {
        await awaitActiveWorktreeBaseRefresh({ sessionId, workDir: readOptions.localTurnDir ?? meta.path }, signal);
        return;
      }
    }
    const currentFailure = getBackgroundCheckoutFailure(sessionId);
    if (currentFailure) throw currentFailure;
    if (meta?.backgroundCheckoutPending) {
      throw new Error(
        `Worktree background checkout for session ${sessionId} did not complete; refusing to run against an incomplete tree`,
      );
    }
    await awaitActiveWorktreeBaseRefresh({ sessionId, workDir: readOptions.localTurnDir ?? meta?.path }, signal);
    return;
  }
}

export async function ensureLocalTurnCheckoutReady(
  session: { id: string; agentKind: string; workDir: string; agentDeviceId: string | null; remoteHostId: string | null },
  signal?: AbortSignal,
): Promise<void> {
  if (session.agentDeviceId || session.remoteHostId) return;
  if (session.agentKind === 'acp') {
    await ensureBackgroundCheckoutReady(session.id, signal);
    await awaitActiveWorktreeBaseRefresh({ sessionId: session.id, workDir: session.workDir }, signal);
    return;
  }
  const localTurnDir = pathKey(session.workDir);
  try {
    if (localTurnDir && getManagedWorktreeBasePath(localTurnDir)) {
      await ensureBackgroundCheckoutReady(session.id, signal, { localTurnDir });
    }
    await awaitActiveWorktreeBaseRefresh({ sessionId: session.id, workDir: session.workDir }, signal);
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    const { message, hint } = classifyError(classifyAny(error));
    throwIpcError('PRECONDITION_FAILED', `工作区检出未完成，已停止本轮任务。${message}。${hint ?? '请检查本地 Git 仓库后重试'}`);
  }
}

export function _resetInMemoryBackgroundCheckoutStateForTests(): void {
  activeBackgroundCheckouts.clear();
  activeBackgroundCheckoutRetries.clear();
  _clearAllBackgroundCheckoutFailuresForTests();
}

async function abortAndAwaitBackgroundCheckout(
  sessionId: string,
  expectedPath: string,
  waitMs = PRECREATED_CHECKOUT_WAIT_MS,
): Promise<boolean> {
  const active = activeBackgroundCheckouts.get(sessionId);
  if (!active || path.resolve(active.path) !== path.resolve(expectedPath)) return true;
  active.controller.abort();
  return awaitBounded(active.done, waitMs);
}

export interface CreateWorktreeOptions {
  activateReservation?: WorktreeMeta;
  refreshDefaultSource?: boolean;
  trackBackgroundCheckout?: boolean;
  strictSelectiveCheckout?: boolean;
  awaitFullCheckout?: boolean;
  assertWriteAllowed?: () => void;
  prepareRuntimeReferences?: () => void;
  syncWorktreePath?: (sessionId: string, worktreePath: string | null) => Promise<void>;
  deferDbSync?: boolean;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  onStageChange?: (stage: 'queued' | 'creating') => void;
  onRollbackConfirmed?: () => void;
  onProgress?: (progress: MultiboxProgressUpdate) => void;
}

export function createWorktreeForHandoff(req: CreateWorktreeReq, options?: CreateWorktreeOptions): Promise<CreateWorktreeResp> {
  return createWorktree(req, { ...options, awaitFullCheckout: true });
}

export async function createWorktree(req: CreateWorktreeReq, options?: CreateWorktreeOptions): Promise<CreateWorktreeResp> {
  options?.assertWriteAllowed?.();
  const owner = store.captureOwnerStamp();
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(options?.signal?.reason);
  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort(options.signal.reason);
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const normalizedRecoveryKey = typeof req.recoveryKey === 'string' && req.recoveryKey.trim()
    ? req.recoveryKey.trim()
    : undefined;
  const activeEntry: ActivePrecreatedCreate = {
    controller,
    owner,
    ...(normalizedRecoveryKey ? { recoveryKey: normalizedRecoveryKey } : {}),
  };
  activePrecreatedCreates.set(req.sessionId, activeEntry);
  const create = async (): Promise<CreateWorktreeResp> => {
    let result: CreateWorktreeResp;
    try {
      result = await withRepoWorktreeQueue(
        req.baseRepo,
        (releaseRepoQueue) => {
          options?.assertWriteAllowed?.();
          worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
          return createWorktreeInner(req, options, releaseRepoQueue, owner, activeEntry);
        },
        {
          signal: controller.signal,
          onQueueWaitStart: () => {
            options?.assertWriteAllowed?.();
            options?.onStageChange?.('queued');
          },
          onQueueAcquired: () => options?.onStageChange?.('creating'),
        },
      );
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      result = { ok: false, error: classifyError(classifyAny(err)) };
    }
    return result.ok || !scopesCreateReceipt(options, owner)
      ? result
      : withUnsettledCreateReceipt(req.sessionId, owner, normalizedRecoveryKey, result);
  };
  try {
    const run = () => withPrecreatedWorktreeOperationQueue(req.sessionId, create, {
      assertWriteAllowed: options?.assertWriteAllowed,
    });
    const result = await (options?.assertWriteAllowed ? withWorktreeGitAdmission(options.assertWriteAllowed, run) : run());
    if (result.ok) {
      scheduleWorktreeDependencyPrep(result.meta, (signal) => ensureBackgroundCheckoutReady(req.sessionId, signal));
    }
    return result;
  } finally {
    if (options?.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    if (activePrecreatedCreates.get(req.sessionId) === activeEntry) {
      activePrecreatedCreates.delete(req.sessionId);
    }
  }
}

async function createWorktreeInner(
  req: CreateWorktreeReq,
  options: CreateWorktreeOptions | undefined,
  releaseRepoQueue: () => void,
  owner: DataOwnerPushStamp,
  activeEntry?: ActivePrecreatedCreate,
): Promise<CreateWorktreeResp> {
  const signal = activeEntry?.controller.signal;
  const assertWriteAllowed = options?.assertWriteAllowed;
  const reservation = options?.activateReservation;
  const scopedReceipt = !reservation && scopesCreateReceipt(options, owner);
  const onRollbackConfirmed = scopedReceipt ? options?.onRollbackConfirmed : undefined;
  const deferCheckout = req.onDemand === true && !req.ephemeral && !reservation &&
    ['cc', 'codex', 'claude-code', 'pi'].includes(req.agentKind ?? '');
  const assertPublish = () => {
    throwIfCreateAborted(signal);
    assertWriteAllowed?.();
    worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
    options?.assertCurrent?.();
  };
  const snap: CreatedSnapshot = {};
  const totalStartedAt = Date.now();
  try {
    throwIfCreateAborted(signal);
    const shouldGenerateName = typeof req.name === 'string' && req.name.trim().length === 0;
    const explicitNameError = shouldGenerateName ? null : validateWorktreeName(req.name);
    if (explicitNameError) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: `worktree 名称非法: ${explicitNameError}`,
          hint: `示例合法值: pensive-lederberg, auto-3l9k0c`,
        },
      };
    }
    const recoveryKey = typeof req.recoveryKey === 'string' ? req.recoveryKey.trim() : null;
    if (
      req.recoveryKey !== undefined &&
      (!recoveryKey ||
        recoveryKey.length < MIN_RECOVERY_KEY_LENGTH ||
        recoveryKey.length > MAX_RECOVERY_KEY_LENGTH ||
        !RECOVERY_KEY_PATTERN.test(recoveryKey))
    ) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: 'worktree 恢复关联键非法',
        },
      };
    }

    const sparseProfileId = typeof req.sparseProfile === 'string' && req.sparseProfile.trim()
      ? req.sparseProfile.trim()
      : undefined;
    if (req.sparseProfile !== undefined && (!sparseProfileId || !isValidWorktreeSparseProfileId(sparseProfileId))) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: 'worktree 稀疏配置名称非法',
        },
      };
    }

    const cwdInfo = await timed('detect cwd', () => detectCwd(req.baseRepo));
    options?.assertCurrent?.();
    if (!cwdInfo.gitInstalled) {
      return {
        ok: false,
        error: classifyError({ cause: { code: 'ENOENT', syscall: 'spawn git' } }),
      };
    }
    if (!cwdInfo.isGitRepo) {
      return {
        ok: false,
        error: classifyError({ stderr: cwdInfo.dubiousOwnership ? 'dubious ownership' : 'not a git repository' }),
      };
    }
    if (cwdInfo.isInsideWorktree) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: '当前目录已在 git worktree 内, 不能在其中再创建 worktree',
        },
      };
    }
    const baseRepo = cwdInfo.repoRoot ?? path.resolve(req.baseRepo);
    let resolvedSparseProfile: ResolvedWorktreeSparseProfile | undefined;
    if (sparseProfileId) {
      const profile = await timed('resolve sparse profile', () => resolveWorktreeSparseProfile(baseRepo, sparseProfileId));
      if (!profile) {
        return {
          ok: false,
          error: {
            kind: 'unknown',
            message: `未找到或无效的稀疏检出配置 "${sparseProfileId}"`,
            hint: '请检查仓库中的 .cindy/worktree-profiles.json 配置，或改选完整工作区',
          },
        };
      }
      resolvedSparseProfile = profile;
    }
    let replacedResidue: string | null = null;
    if (scopedReceipt) {
      const previous = store.getForRead(req.sessionId);
      replacedResidue = previous && owner.dataOwnerId
        ? await failedCreateResidueGeneration(previous, owner.dataOwnerId, recoveryKey ?? undefined)
        : null;
      const sameOwner = previous?.ownerStamp?.dataOwnerId === owner.dataOwnerId;
      const sameRequest = sameOwner && Boolean(recoveryKey) && previous?.recoveryKey === recoveryKey;
      if (previous && replacedResidue === null && (!sameRequest || previous.backgroundCheckoutPending)) {
        const error: WorktreeError = { kind: 'unknown', message: 'Worktree creation already has a receipt for this task' };
        return sameRequest ? { ok: false, error, recoverable: true, meta: previous } : { ok: false, error };
      }
    }

    const sourceBranch = reservation?.pendingCommit ?? req.sourceBranch;
    const resolveOriginAlias = options?.refreshDefaultSource && sourceBranch.startsWith('origin/');

    if (recoveryKey && !reservation) {
      const existing = readAfterWait(req.sessionId, options ?? {});
      if (existing && (replacedResidue === null || existing.generation !== replacedResidue)) {
        const sameOwner = existing.ownerStamp?.dataOwnerId === owner.dataOwnerId;
        const sameKey = sameOwner && existing.recoveryKey === recoveryKey;
        const sameRepo = sameKey && (await sameNormalizedPath(existing.baseRepo, baseRepo));
        const sameBranch = sameKey
          && (existing.sourceBranch === sourceBranch
            || (resolveOriginAlias && existing.sourceBranch === `refs/heads/${sourceBranch}`));
        const sameSparseProfile = (existing.sparseProfile ?? undefined) === (sparseProfileId ?? undefined);
        if (sameKey && sameRepo && sameBranch && sameSparseProfile && !existing.quarantinePath && (await pathExists(existing.path))) {
          if (existing.pendingCommit) {
            if (!deferCheckout) throw new Error('The reserved worktree requires on-demand checkout');
            await checkReservation(existing);
          }
          if (options?.awaitFullCheckout) {
            releaseRepoQueue();
            await ensureBackgroundCheckoutReady(req.sessionId, signal, options ?? {});
          }
          throwIfCreateAborted(signal);
          options?.assertWriteAllowed?.();
          worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
          options?.assertCurrent?.();
          const latest = readAfterWait(req.sessionId, options ?? {});
          if (latest && latest.ownerStamp?.dataOwnerId === owner.dataOwnerId
            && latest.recoveryKey === recoveryKey && latest.path === existing.path
            && latest.baseRepo === existing.baseRepo && latest.sourceBranch === existing.sourceBranch
            && !latest.quarantinePath && (await pathExists(latest.path))) {
            if (latest.generation !== existing.generation) throw new Error('The reserved worktree changed');
            if (latest.pendingCommit) await checkReservation(latest);
            log.info(`[worktree:create] idempotent replay reused existing worktree for session ${req.sessionId}`);
            return { ok: true, meta: latest };
          }
        }
        return {
          ok: false,
          error: {
            kind: 'unknown',
            message: '该任务已关联其他 worktree，或其目录已不可用',
          },
        };
      }
    }

    const verifiedSource = await timed('verify source', () => resolveWorktreeSource(baseRepo, sourceBranch, signal));
    if (!verifiedSource) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: `源分支 "${sourceBranch}" 不存在`,
          hint: '请刷新分支列表或选择其他源分支',
        },
      };
    }

    const checkoutSource = verifiedSource.ref;
    const refreshDefaultStaleBase = options?.refreshDefaultSource
      ? await refreshSelectedDefaultSourceDetailed(baseRepo, sourceBranch)
      : null;
    const rawBaseStale = req.baseStale ?? refreshDefaultStaleBase ?? reservation?.baseStale;
    const resolveBaseStaleForCommit = (commit: string | undefined) =>
      rawBaseStale
        ? {
            ...rawBaseStale,
            ...(rawBaseStale.baseCommit ? {} : commit ? { baseCommit: commit } : {}),
          }
        : undefined;

    const [taken, partialClone] = await Promise.all([
      timed('collect taken names', () => getTakenNames(baseRepo)),
      options?.awaitFullCheckout && !resolvedSparseProfile && !deferCheckout
        ? hasPromisorRemote(baseRepo, signal)
        : false,
    ]);
    const requestedName = shouldGenerateName ? generateUniqueName(taken) : req.name;
    const nameError = validateWorktreeName(requestedName);
    if (nameError) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: `worktree 名称非法: ${nameError}`,
          hint: `示例合法值: pensive-lederberg, auto-3l9k0c`,
        },
      };
    }
    let name = reservation ? reservation.name : avoidCollision(requestedName, taken);
    let worktreePath = path.join(baseRepo, MANAGED_WORKTREE_DIR_NAME, name);
    let attempts = 0;
    while (!reservation && (await pathExists(worktreePath)) && attempts < 100) {
      const all = [...taken, name];
      name = avoidCollision(name, all);
      worktreePath = path.join(baseRepo, MANAGED_WORKTREE_DIR_NAME, name);
      attempts += 1;
    }
    if (activeEntry) activeEntry.worktreePath = worktreePath;

    let bgFinished = false;
    let publishedGeneration: string | null = null;
    let checkoutCommit = verifiedSource.commit;
    const persistCheckoutTimeout = async (generation: string): Promise<void> => {
      if (!isConfirmedCheckoutTimeout(getBackgroundCheckoutFailure(req.sessionId))) return;
      try {
        await withWorktreeResourceLock(worktreePath, async () => {
          assertPublish();
          const currentOwner = store.captureOwnerStamp();
          if (currentOwner.dataOwnerId !== owner.dataOwnerId || currentOwner.ownerGeneration !== owner.ownerGeneration) return;
          const current = store.get(req.sessionId);
          if (!current || current.generation !== generation || !current.backgroundCheckoutPending || current.path !== worktreePath) return;
          await store.set(req.sessionId, {
            ...current, checkoutTimeoutRecovery: {
              generation, head: checkoutCommit, checkoutFlag: checkoutTimeoutHookFlag(current, getBackgroundCheckoutFailure(req.sessionId)),
            },
          }, assertPublish, { ...metadataOnlyWrite, owner, expectedGeneration: generation });
        });
      } catch (error) {
        log.warn('[worktree] failed to persist background checkout timeout recovery:', error);
      }
    };
    const clearBackgroundCheckoutPending = async (generation: string): Promise<void> => {
      try {
        await withWorktreeResourceLock(worktreePath, async () => {
          const current = store.get(req.sessionId);
          if (!current || current.generation !== generation || !current.backgroundCheckoutPending) return;
          const next = { ...current };
          delete next.backgroundCheckoutPending;
          next.creationMs = Date.now() - totalStartedAt;
          await store.set(req.sessionId, next, undefined, metadataOnlyWrite);
        });
      } catch (err) {
        log.warn(
          `[worktree] failed to clear backgroundCheckoutPending for ${worktreePath}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    };

    const resp = await withWorktreeResourceLock(worktreePath, async (): Promise<CreateWorktreeResp> => {
      if (scopedReceipt) {
        const expected = path.join(await physicalWorktreeKey(baseRepo), MANAGED_WORKTREE_DIR_NAME, name);
        const match = process.platform === 'win32' ? expected.toLowerCase() : expected;
        if ((await physicalWorktreeKey(worktreePath)) !== match || await pathExists(worktreePath)) {
          throwIpcError('PERMISSION_DENIED', 'The worktree target is outside its primary repository');
        }
      }
      assertPublish();
      options?.prepareRuntimeReferences?.();
      const branch = getBranchName(name);
      const generation = randomUUID();
      const receipt: WorktreeMeta = {
        sessionId: req.sessionId, name, path: worktreePath, baseRepo, branch,
        sourceBranch: reservation?.sourceBranch ?? (resolveOriginAlias ? checkoutSource : sourceBranch),
        createdAt: nowIso(), generation, ...(recoveryKey ? { recoveryKey } : {}), ephemeral: req.ephemeral ?? false,
        ...(resolvedSparseProfile ? { sparseProfile: resolvedSparseProfile.id } : {}),
      };
      if (deferCheckout) {
        const pendingCommit = await revParseCommit(baseRepo, checkoutSource);
        if (!pendingCommit) throw new Error('Unable to pin the selected branch');
        const deferredBaseStale = resolveBaseStaleForCommit(pendingCommit);
        const meta = { ...receipt, pendingCommit,
          ...(deferredBaseStale ? { baseStale: deferredBaseStale } : {}),
          ...(owner.dataOwnerId ? { ownerStamp: { dataOwnerId: owner.dataOwnerId } } : {}) };
        await ensureManagedWorktreeExcluded(baseRepo, worktreePath, assertWriteAllowed);
        assertPublish();
        await fs.mkdir(path.dirname(worktreePath), { recursive: true });
        await reserveCheckout(meta, assertPublish);
        try {
          await store.set(req.sessionId, meta, assertPublish, {
            syncDb: !options?.deferDbSync, owner, assertWriteAllowed,
            syncWorktreePath: options?.syncWorktreePath, expectedGeneration: replacedResidue,
          });
        } catch (error) {
          if (store.getForRead(req.sessionId)?.generation === generation) throw error;
          await releaseCheckout(meta, () => assertWriteAllowed?.()).catch(() => undefined);
          await forgetReservationRef(meta, () => assertWriteAllowed?.()).catch(() => undefined);
          throw error;
        }
        return { ok: true, meta };
      }
      if (reservation) {
        const current = store.getForRead(req.sessionId);
        if (!reservation.generation || current?.generation !== reservation.generation ||
            !current.pendingCommit || current.pendingCommit !== sourceBranch || current.path !== worktreePath ||
            current.branch !== branch || current.ownerStamp?.dataOwnerId !== owner.dataOwnerId) {
          throw new Error('Worktree reservation changed');
        }
        if (current.activatingBranch) {
          try {
            await prepareFailedActivationForRecovery(current, assertPublish);
          } catch (err) {
            if (err instanceof Error && err.message === 'The reserved branch is in use') {
              throw new Error('Worktree reservation changed');
            }
            throw err;
          }
        }
        if (!(await pathExists(worktreePath))) {
          if (!current.activatingBranch || (await isRegisteredWorktreePath(baseRepo, worktreePath))) {
            throw new Error('Worktree reservation changed');
          }
          await reserveCheckout(current, assertPublish);
        }
        if (await readLocalBranchTip(baseRepo, branch)) throw new Error('Worktree reservation changed');
        await checkReservation(current);
        const activating: WorktreeMeta = { ...current, activatingBranch: true };
        snap.reservationSessionId = current.sessionId;
        snap.releasedReservation = activating;
        await store.set(req.sessionId, activating, assertPublish, {
          owner, assertWriteAllowed: assertPublish, syncDb: false, expectedGeneration: current.generation,
        });
        await releaseCheckout(activating, assertPublish);
      }
      if (scopedReceipt) {
        snap.pendingReceipt = {
          sessionId: req.sessionId, generation, path: worktreePath,
          branch: {
            baseRepo, branch,
            preexisted: (await readLocalBranchTip(baseRepo, branch)) !== null,
            sourceCommit: await revParseCommit(baseRepo, checkoutSource),
          },
        };
        await store.set(req.sessionId, { ...receipt, backgroundCheckoutPending: true }, undefined, {
          owner, assertWriteAllowed: assertPublish, syncDb: false, expectedGeneration: replacedResidue,
        });
      }
      await ensureManagedWorktreeExcluded(baseRepo, worktreePath, assertWriteAllowed);
      const parentDir = path.dirname(worktreePath);
      await timed('ensure parent directory', () => {
        assertWriteAllowed?.();
        return fs.mkdir(parentDir, { recursive: true });
      });
      snap.parentEnsured = parentDir;

      const useMultibox = resolvedSparseProfile
        ? false
        : await timed('detect multibox', () => shouldUseMultibox(baseRepo, { purpose: 'create' }));
      throwIfCreateAborted(signal);
      const pathPreexisted = await pathExists(worktreePath);
      const branchOrigin: CreatedBranchOrigin | undefined =
        snap.pendingReceipt?.branch
        ?? (useMultibox || reservation
          ? {
              baseRepo,
              branch,
              preexisted: (await readLocalBranchTip(baseRepo, branch)) !== null,
              sourceCommit: await revParseCommit(baseRepo, checkoutSource),
            }
          : undefined);
      const createGitOpts = signal ? { signal } : undefined;
      const onWorktreeProgress = options?.onProgress;
      const reportCheckoutProgress = onWorktreeProgress
        ? (progress: MultiboxProgressUpdate) => {
            assertWriteAllowed?.();
            onWorktreeProgress(progress);
          }
        : undefined;
      let multiboxEnv: Record<string, string> | undefined;
      let multiboxWarnings: string[] | undefined;
      if (useMultibox) {
        try {
          const multiboxGitOpts = {
            ...(createGitOpts ?? {}),
            extraEnv: buildMultiboxGitEnv(),
            ...(options?.onProgress
              ? {
                  onStderrLine: (line: string) => {
                    const update = parseMultiboxProgressLine(line);
                    if (update) {
                      assertWriteAllowed?.();
                      options.onProgress?.(update);
                    }
                  },
                }
              : {}),
          };
          const added = await timed('git multibox add', () =>
            withMultiboxHeavyOpQueue(
              () => gitExec(buildMultiboxAddArgs(branch, worktreePath, checkoutSource), baseRepo, multiboxGitOpts),
              {
                baseRepo,
                signal,
                onQueueWaitStart: () => options?.onStageChange?.('queued'),
                onQueueAcquired: () => options?.onStageChange?.('creating'),
              },
            ),
          );
          const parsedSummary = parseMultiboxAddResult(added.stdout);
          logMultiboxAddResult(worktreePath, added.stdout, parsedSummary);
          if (parsedSummary && Object.keys(parsedSummary.environment).length > 0) {
            multiboxEnv = parsedSummary.environment;
          }
          if (parsedSummary && parsedSummary.warnings.length > 0) {
            multiboxWarnings = parsedSummary.warnings;
          }
          if (!assertWriteAllowed) maybeTriggerMultiboxAutoUpdate();
        } catch (err) {
          if (err instanceof GitExecError && err.cleanupUnconfirmed) {
            snap.checkoutCleanupUnconfirmed = true;
          } else {
            recordIncompleteWorktreeCreate(snap, pathPreexisted, worktreePath, baseRepo, true, branchOrigin);
          }
          return { ok: false, error: classifyError(classifyAny(err)) };
        }
      } else {
        const sourceCommit = !branchOrigin && options?.refreshDefaultSource && checkoutSource.startsWith('refs/remotes/origin/')
          ? await revParseCommit(baseRepo, checkoutSource)
          : verifiedSource.commit;
        if (sourceCommit) checkoutCommit = sourceCommit;
        const addArgs = buildWorktreeAddArgs(branch, worktreePath, checkoutSource);
        try {
          await timed('git worktree add', () => gitExec(addArgs, baseRepo, createGitOpts));
        } catch (err) {
          if (err instanceof GitExecError && /filename too long|core\.longpaths/i.test(err.stderr)) {
            try {
              await gitExec(['config', '--global', 'core.longpaths', 'true']);
              await timed('git worktree add retry', () => gitExec(addArgs, baseRepo, createGitOpts));
            } catch (retryErr) {
              recordIncompleteWorktreeCreate(snap, pathPreexisted, worktreePath, baseRepo, false, branchOrigin);
              return { ok: false, error: classifyError(classifyAny(retryErr)) };
            }
          } else {
            recordIncompleteWorktreeCreate(snap, pathPreexisted, worktreePath, baseRepo, false, branchOrigin);
            return { ok: false, error: classifyError(classifyAny(err)) };
          }
        }
        if (!branchOrigin && sourceCommit) {
          snap.createdBranch = { baseRepo, branch, preexisted: false, sourceCommit, sourceRef: checkoutSource };
        }
      }
      snap.worktreeAdded = { path: worktreePath, baseRepo, multibox: useMultibox };
      if (branchOrigin && !branchOrigin.preexisted) {
        snap.createdBranch = branchOrigin;
      }
      snap.checkoutIncomplete = !useMultibox;
      throwIfCreateAborted(signal);

      let bgPromise: Promise<void> | undefined;
      let bgDone: Promise<void> | undefined;
      let bgAbortController: AbortController | undefined;
      let onCreateAbort: (() => void) | undefined;
      if (useMultibox) {
        releaseRepoQueue();
      } else {
        const checkoutLease = await acquireWorktreeRuntimeLease(`checkout:${req.sessionId}`, worktreePath, assertWriteAllowed);
        if (!checkoutLease) throw new Error('managed checkout runtime lease is missing');
        releaseRepoQueue();
        let requireCompleteCheckout = true;
        try {
          const partialDeadline = performance.now() + CHECKOUT_TIMEOUT_MS;
          const [sparse, batchPartialCheckout] = await Promise.all([
            resolvedSparseProfile ? true : hasInheritedSparseCheckout(baseRepo, worktreePath, signal),
            partialClone && needsBatchCheckout(worktreePath, partialDeadline, signal),
          ]);
          requireCompleteCheckout = sparse || Boolean(options?.awaitFullCheckout);
          if (requireCompleteCheckout) {
            const gitOptions: GitExecOpts = {
              disableAutoMaintenance: true,
              idleTimeoutMs: CHECKOUT_TIMEOUT_MS,
              extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
              signal,
              onSpawn: (pid) => recordWorktreeRuntimeLeaseChild(checkoutLease, pid),
              ...checkoutProgressGitOptions(reportCheckoutProgress),
            };
            await timed(resolvedSparseProfile ? 'sparse checkout' : 'full checkout', () => withCheckoutQueue(async () => {
              if (resolvedSparseProfile) {
                await applyWorktreeSparseProfile(
                  worktreePath,
                  resolvedSparseProfile,
                  gitOptions,
                  () => { snap.checkoutIncomplete = false; },
                );
              } else if (sparse || batchPartialCheckout) {
                const { stdout } = await gitExec(['rev-parse', '--verify', 'HEAD'], worktreePath, gitOptions);
                const head = stdout.trim();
                await gitExec(['read-tree', '-m', '-u', '--no-recurse-submodules', '-v', head], worktreePath, {
                  ...gitOptions,
                  enableLongPaths: true,
                });
                snap.checkoutIncomplete = false;
                await gitExec(['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, '0'], worktreePath, gitOptions);
              } else {
                await checkoutRemainingPaths(worktreePath, gitOptions, Boolean(onRollbackConfirmed));
                snap.checkoutIncomplete = false;
              }
            }, signal));
          } else {
            bgAbortController = new AbortController();
            onCreateAbort = () => bgAbortController?.abort();
            if (signal?.aborted) {
              bgAbortController.abort();
            } else {
              signal?.addEventListener('abort', onCreateAbort, { once: true });
            }
            const stageRes = await timed('stage checkout', () => stageCheckout(
              worktreePath,
              (pid) => recordWorktreeRuntimeLeaseChild(checkoutLease, pid),
              bgAbortController!.signal,
              () => requireCompleteCheckout || Boolean(options?.strictSelectiveCheckout),
              () => { requireCompleteCheckout = true; },
              reportCheckoutProgress,
              () => {
                assertPublish();
                const current = store.captureOwnerStamp();
                if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
                  throw new Error('Worktree owner changed during background checkout');
                }
              },
            ));
            bgPromise = stageRes.fullCheckoutPromise
              .then(async () => {
                bgFinished = true;
                snap.checkoutIncomplete = false;
                if (publishedGeneration) {
                  await clearBackgroundCheckoutPending(publishedGeneration);
                }
              })
              .catch((err: unknown) => {
                if (err instanceof GitExecError && err.cleanupUnconfirmed) {
                  snap.checkoutCleanupUnconfirmed = true;
                }
                throw err;
              })
              .finally(async () => {
                if (onCreateAbort) signal?.removeEventListener('abort', onCreateAbort);
                if (!snap.checkoutCleanupUnconfirmed) {
                  await releaseWorktreeRuntimeLease(checkoutLease);
                }
              });
            clearBackgroundCheckoutFailure(req.sessionId);
            bgDone = bgPromise.then(
              () => {
                clearBackgroundCheckoutFailure(req.sessionId);
              },
              async (err: unknown) => {
                recordBackgroundCheckoutFailure(req.sessionId, err);
                if (publishedGeneration) await persistCheckoutTimeout(publishedGeneration);
              },
            );
            snap.backgroundCheckout = bgDone;
            snap.backgroundCheckoutAbort = bgAbortController;
            const bgEntry: ActiveBackgroundCheckout = {
              controller: bgAbortController,
              path: worktreePath,
              promise: bgPromise,
              done: bgDone,
            };
            activeBackgroundCheckouts.set(req.sessionId, bgEntry);
            void bgDone.finally(() => {
              if (activeBackgroundCheckouts.get(req.sessionId) === bgEntry) {
                activeBackgroundCheckouts.delete(req.sessionId);
              }
            });
            if (requireCompleteCheckout) await bgPromise;
          }
        } catch (err) {
          if (err instanceof GitExecError && err.cleanupUnconfirmed) {
            snap.checkoutCleanupUnconfirmed = true;
            throw err;
          }
          if (requireCompleteCheckout || options?.strictSelectiveCheckout || signal?.aborted) throw err;
          log.warn(
            `[worktree] stageCheckout failed for ${worktreePath}:`,
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          if (!bgPromise) {
            if (onCreateAbort) signal?.removeEventListener('abort', onCreateAbort);
            if (!snap.checkoutCleanupUnconfirmed) await releaseWorktreeRuntimeLease(checkoutLease);
          }
        }
      }
      bgPromise?.catch(() => {});

      throwIfCreateAborted(signal);
      try {
        await timed('copy .claude/.sivi', () => copyClaudeSiviDirs(baseRepo, worktreePath, { assertWriteAllowed }));
      } catch (err) {
        log.warn(
          `[worktree] copy .claude/.sivi failed for ${worktreePath}:`,
          err instanceof Error ? err.message : String(err),
        );
      }

      throwIfCreateAborted(signal);
      try {
        const results = await timed('apply include file', () => applyWorktreeIncludeFile(baseRepo, worktreePath, {
          ...(useMultibox ? { overwriteExisting: false } : {}),
          assertWriteAllowed,
        }));
        const failed = results.filter((r) => r.status === 'failed');
        if (failed.length > 0) {
          log.warn(
            `[worktree] ${failed.length} include files failed to copy:`,
            failed.slice(0, 5).map((f) => `${f.relpath}: ${f.error ?? '<no error>'}`),
          );
        }
      } catch (err) {
        log.warn(
          `[worktree] applyWorktreeIncludeFile failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        assertPublish();
      } catch (error) {
        bgAbortController?.abort();
        await bgDone?.catch(() => undefined);
        throw error;
      }
      const resolvedBaseStale = resolveBaseStaleForCommit(checkoutCommit);
      const meta: WorktreeMeta = {
        ...receipt,
        creationMs: Date.now() - totalStartedAt,
        ...((scopedReceipt || reservation) && owner.dataOwnerId ? { ownerStamp: { dataOwnerId: owner.dataOwnerId } } : {}),
        ...(bgPromise && !bgFinished ? { backgroundCheckoutPending: true } : {}),
        ...(useMultibox ? { multibox: true } : {}),
        ...(multiboxEnv ? { multiboxEnv } : {}),
        ...(multiboxWarnings ? { multiboxWarnings } : {}),
        ...(resolvedBaseStale ? { baseStale: resolvedBaseStale } : {}),
      };
      await timed('persist metadata', () => store.set(req.sessionId, meta, async () => {
        throwIfCreateAborted(signal);
        options?.assertWriteAllowed?.();
        worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
        options?.assertCurrent?.();
      }, {
        syncDb: !options?.deferDbSync, owner,
        assertWriteAllowed: assertWriteAllowed ? assertPublish : undefined, syncWorktreePath: options?.syncWorktreePath,
        expectedGeneration: scopedReceipt ? generation : reservation?.generation,
      }));

      if (reservation) await forgetReservationRef(reservation, () => assertWriteAllowed?.()).catch(() => undefined);
      if (owner.dataOwnerId && !useMultibox && !meta.backgroundCheckoutPending) {
        void refreshWorktreePackIndex(baseRepo, () => {
          assertPublish();
          const current = store.captureOwnerStamp();
          if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
            throw new Error('Worktree owner changed before pack index refresh');
          }
        });
      }
      log.info(`[worktree:create] total completed in ${Date.now() - totalStartedAt}ms`);
      return { ok: true, meta };
    }, signal, assertWriteAllowed);
    if (!resp.ok && (snap.pendingReceipt || snap.worktreeAdded || snap.createdBranch || snap.releasedReservation)) {
      releaseRepoQueue();
      const rolledBack = await rollbackPartialCreate(snap, assertWriteAllowed);
      if (snap.pendingReceipt) {
        return await settleFailedCreate(snap, resp, rolledBack, assertWriteAllowed, onRollbackConfirmed);
      }
      await restoreReleasedReservation(snap, rolledBack, assertWriteAllowed);
      return resp;
    }
    if (resp.ok && resp.meta.generation) {
      publishedGeneration = resp.meta.generation;
      if (bgFinished && resp.meta.backgroundCheckoutPending) {
        await clearBackgroundCheckoutPending(publishedGeneration);
      }
      await persistCheckoutTimeout(publishedGeneration);
    }
    return resp;
  } catch (err) {
    releaseRepoQueue();
    snap.backgroundCheckoutAbort?.abort();
    if (options?.trackBackgroundCheckout) {
      await awaitBackgroundCheckout(req.sessionId);
    }
    const rolledBack = await rollbackPartialCreate(snap, assertWriteAllowed);
    const failure = await settleFailedCreate(
      snap, { ok: false, error: classifyError(classifyAny(err, Boolean(onRollbackConfirmed))) },
      rolledBack, assertWriteAllowed, onRollbackConfirmed,
    );
    await restoreReleasedReservation(snap, rolledBack, assertWriteAllowed);
    if (!(assertWriteAllowed ? store.getForRead(req.sessionId) : store.get(req.sessionId))) {
      clearBackgroundCheckoutFailure(req.sessionId);
    }
    log.warn(
      `[worktree:create] failed after ${Date.now() - totalStartedAt}ms:`,
      err instanceof Error ? err.message : String(err),
    );
    return failure;
  }
}

async function isValidReservation(meta: WorktreeMeta): Promise<boolean> {
  return await checkReservation(meta).then(() => true, () => false);
}

async function cleanupIncompleteWorktreeTarget(
  baseRepo: string,
  wp: string,
  assertWriteAllowed?: () => void,
): Promise<boolean> {
  const dirExists = await pathExists(wp);
  const registered = await isRegisteredWorktreePath(baseRepo, wp);
  if (!dirExists && !registered) return true;
  if (registered && dirExists) {
    if (await pathExists(path.join(wp, '.git'))) {
      if ((await listNonReproducibleIgnoredFiles(baseRepo, wp)).length > 0) return false;
      if (await isIncompleteCheckoutWorktreeDirty(wp, assertWriteAllowed)) return false;
      await gitExec(['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', wp], baseRepo);
      return !(await pathExists(wp)) && !(await isRegisteredWorktreePath(baseRepo, wp));
    }
    if ((await fs.readdir(wp)).length > 0) return false;
    await fs.rm(wp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    await gitExec(['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', wp], baseRepo);
    return !(await pathExists(wp)) && !(await isRegisteredWorktreePath(baseRepo, wp));
  }
  if (!registered && dirExists) {
    if (await pathExists(path.join(wp, '.git'))) {
      if ((await listNonReproducibleIgnoredFiles(baseRepo, wp)).length > 0) return false;
      if (await isIncompleteCheckoutWorktreeDirty(wp, assertWriteAllowed)) return false;
    } else if ((await fs.readdir(wp)).length > 0) {
      return false;
    }
    await fs.rm(wp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return !(await pathExists(wp));
  }
  await gitExec(['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', wp], baseRepo);
  return !(await isRegisteredWorktreePath(baseRepo, wp));
}

async function prepareFailedActivationForRecovery(current: WorktreeMeta, guard: () => void): Promise<void> {
  if (!current.activatingBranch) return;
  await assertActivationBranchRecoverable(current);
  if (!(await isValidReservation(current))) {
    const cleaned = await cleanupIncompleteWorktreeTarget(current.baseRepo, current.path, guard);
    if (!cleaned) {
      throw new Error('Failed to clean up incomplete checkout reservation');
    }
  }
  await withdrawActivationBranchIfRecoverable(current);
}

export async function restoreReservation(meta: WorktreeMeta, guard: () => void): Promise<void> {
  if (!meta.pendingCommit || !meta.generation) throw new Error('Invalid worktree reservation');
  await withWorktreeResourceLock(meta.path, async () => {
    guard();
    const current = store.getForRead(meta.sessionId);
    if (!current || current.generation !== meta.generation || !current.pendingCommit) throw new Error('Reservation changed');
    await prepareFailedActivationForRecovery(current, guard);
    if (!(await pathExists(current.path))) {
      await assertActivationBranchRecoverable(current);
      await reserveCheckout(current, guard);
    }
    await checkReservation(current);
    if (current.activatingBranch) {
      const cleared = { ...current };
      delete cleared.activatingBranch;
      await store.set(meta.sessionId, cleared, guard, {
        syncDb: false,
        assertWriteAllowed: guard,
        expectedGeneration: meta.generation,
      });
    }
    guard();
  }, undefined, guard);
}

export const REMOVAL_PREVIEW_BUDGET_MS = 5_000;

export interface RemovalPreviewOptions {
  budgetMs?: number;
  reuseRunningFsMonitor?: boolean;
}

function isPreviewTimeoutError(error: unknown): boolean {
  if (error instanceof SnapshotOperationDeadlineError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { timedOut?: unknown; aborted?: unknown; name?: unknown; code?: unknown };
  return (
    candidate.timedOut === true
    || candidate.aborted === true
    || candidate.name === 'AbortError'
    || candidate.code === 'ETIMEDOUT'
  );
}

export async function getRemovalPreview(
  sessionId: string,
  options?: RemovalPreviewOptions,
): Promise<WorktreeRemovalPreview> {
  return inspectRemovalPreview(store.get(sessionId), { reuseRunningFsMonitor: true, ...options });
}

export async function inspectRemovalPreview(
  meta: WorktreeMeta | null,
  options?: RemovalPreviewOptions & { gitDir?: string; exec?: typeof gitExec },
): Promise<WorktreeRemovalPreview> {
  if (!meta || meta.ephemeral) return { hasWorktree: false, dirty: false };
  const worktreePath = activeWorktreePath(meta);
  const discardFlag = meta.quarantinePath ? {} : { canDiscardChanges: true as const };
  const rawBudget = options?.budgetMs;
  const budgetMs =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
      ? rawBudget
      : REMOVAL_PREVIEW_BUDGET_MS;

  try {
    return await new OperationBudget(budgetMs).run(async (): Promise<WorktreeRemovalPreview> => {
      try {
        await operationWait(fs.access(worktreePath));
      } catch (error) {
        if (isPreviewTimeoutError(error)) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { hasWorktree: false, dirty: false };
        }
        return { hasWorktree: true, dirty: true, state: 'check-failed' };
      }

      const fastGitDir = options?.gitDir ?? await operationWait(resolveWorktreeGitDirFast(worktreePath));
      let gitOpState: GitOperationStateKind | null = null;
      if (fastGitDir) {
        gitOpState = await operationWait(inspectGitOperationStateInDir(fastGitDir));
        if (gitOpState === 'active') {
          return { hasWorktree: true, dirty: true, state: 'git-operation', ...discardFlag };
        }
      }

      const status = await inspectWorktreeStatus(
        worktreePath,
        { repairSafeDirectory: false, reuseRunningFsMonitor: options?.reuseRunningFsMonitor === true },
        options?.exec,
      );
      if (status.status === 'timed-out') {
        return { hasWorktree: true, dirty: true, state: 'timed-out' };
      }
      if (status.status === 'error') {
        return { hasWorktree: true, dirty: true, state: 'check-failed' };
      }
      if (status.status === 'unmerged') {
        return { hasWorktree: true, dirty: true, state: 'git-operation', ...discardFlag };
      }
      if (status.status === 'dirty') {
        if (gitOpState === null) {
          const resolvedState = await operationWait(
            inspectGitOperationState(worktreePath, {
              repairSafeDirectory: false,
            }),
          );
          if (resolvedState === 'active') {
            return { hasWorktree: true, dirty: true, state: 'git-operation', ...discardFlag };
          }
        }
        return { hasWorktree: true, dirty: true, state: 'dirty', ...discardFlag };
      }

      const finalGitOpState = fastGitDir
        ? await operationWait(inspectGitOperationStateInDir(fastGitDir))
        : await operationWait(inspectGitOperationState(worktreePath, { repairSafeDirectory: false }));
      if (finalGitOpState === 'active') {
        return { hasWorktree: true, dirty: true, state: 'git-operation', ...discardFlag };
      }
      return {
        hasWorktree: true,
        dirty: false,
        state: 'clean',
        ...(finalGitOpState === 'orphan-rebase-head' ? { orphanRebaseHead: true as const } : {}),
      };
    });
  } catch (error) {
    if (isPreviewTimeoutError(error)) {
      return { hasWorktree: true, dirty: true, state: 'timed-out' };
    }
    return { hasWorktree: true, dirty: true, state: 'check-failed' };
  }
}

const removeWorktreeQueues = new Map<string, Promise<void>>();

export interface RemoveWorktreeOptions {
  canRemove?: () => Promise<boolean>;
  assertWriteAllowed?: () => void;
  ownerId?: string;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  preserveDirty?: boolean;
  reclaimOrphanedRuntimeLeases?: boolean;
  onMissingCheckoutPruned?: () => void;
}

type PrecreatedRemoveOptions = Pick<
  RemoveWorktreeOptions, 'canRemove' | 'reclaimOrphanedRuntimeLeases' | 'assertWriteAllowed' | 'ownerId'
>;

function readAfterWait(sessionId: string, options: { assertWriteAllowed?: () => void }): WorktreeMeta | null {
  return options.assertWriteAllowed ? store.getForRead(sessionId) : store.get(sessionId);
}

function requirePrecreatedOwner(meta: WorktreeMeta | null, options: PrecreatedRemoveOptions): void {
  if (meta && options.ownerId && meta.ownerStamp?.dataOwnerId !== options.ownerId) {
    throwIpcError('PERMISSION_DENIED', 'Worktree belongs to another owner');
  }
}

export async function removeWorktreeForSession(
  sessionId: string,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  if (!options.preserveDirty && !options.canRemove) {
    options = { ...options, preserveDirty: true, canRemove: async () => {
      try {
        const db = getDbClient();
        return Boolean(db.readLocalWorktreeReferences)
          && !(await db.readLocalWorktreeReferences!()).some((row) => row.id === sessionId);
      } catch { return false; }
    } };
  }
  const cancelDependencyPrep = async () => {
    const prepared = store.get(sessionId);
    if (prepared && (!options.canRemove || await options.canRemove())) {
      await removeWorktreeDependencyPrep(prepared.path);
    }
  };
  await cancelDependencyPrep();
  const activeCheckout = activeBackgroundCheckouts.get(sessionId);
  if (activeCheckout) {
    await activeCheckout.done;
    await cancelDependencyPrep();
  }
  await awaitBackgroundCheckout(sessionId);
  if (!options.preserveDirty && !store.get(sessionId)?.pendingCommit) {
    const meta = store.get(sessionId);
    if (!meta) return;
    await withWorktreeRestoreMutation(sessionId, () => worktreeManagerPorts().recycleManagedWorktree(meta, {
      ...options,
      onRemoved: () => {
        clearBackgroundCheckoutFailure(sessionId);
        return removeWorktreeSafeDirectory(meta.baseRepo, meta.path);
      },
    }));
    return;
  }
  const previous = removeWorktreeQueues.get(sessionId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const meta = store.get(sessionId);
      if (meta) await withWorktreeResourceLock(meta.path, () => removeWorktreeForSessionInner(sessionId, options));
    });
  removeWorktreeQueues.set(sessionId, run);
  try {
    await run;
  } finally {
    if (removeWorktreeQueues.get(sessionId) === run) {
      removeWorktreeQueues.delete(sessionId);
    }
  }
}

async function removePrecreatedWorktreeWithReason(
  sessionId: string,
  options: RemoveWorktreeOptions,
): Promise<PrecreatedWorktreePreserveReason | null> {
  const assertWrite = options.assertWriteAllowed;
  let preserveReason: PrecreatedWorktreePreserveReason | null = null;
  const previous = removeWorktreeQueues.get(sessionId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const meta = readAfterWait(sessionId, options);
      requirePrecreatedOwner(meta, options);
      if (meta) {
        preserveReason = await withWorktreeResourceLock(meta.path, () =>
          removeWorktreeForSessionInner(sessionId, options),
        undefined, assertWrite);
      }
    });
  assertWrite?.();
  removeWorktreeQueues.set(sessionId, run);
  try {
    await run;
  } finally {
    if (removeWorktreeQueues.get(sessionId) === run) {
      removeWorktreeQueues.delete(sessionId);
    }
  }
  return preserveReason;
}

export async function releaseReservedWorktreeCheckout(
  meta: WorktreeMeta,
  guard: () => void,
  options: { requireDirectoryAbsent?: boolean; strictRef?: boolean } = {},
): Promise<void> {
  if (!meta.pendingCommit) throw new Error('Invalid worktree reservation');
  const hasValidReservation = (await pathExists(meta.path)) && (await isValidReservation(meta));
  if (hasValidReservation) {
    await releaseCheckout(meta, guard);
  } else if (meta.activatingBranch) {
    if ((await pathExists(meta.path)) || (await isRegisteredWorktreePath(meta.baseRepo, meta.path))) {
      await assertActivationBranchRecoverable(meta);
    }
    if (!(await cleanupIncompleteWorktreeTarget(meta.baseRepo, meta.path, guard))) {
      throw new Error('Failed to clean up incomplete checkout reservation');
    }
  } else if (await pathExists(meta.path)) {
    await releaseCheckout(meta, guard);
  }
  if (
    meta.activatingBranch
    && !(await pathExists(meta.path))
    && !(await isRegisteredWorktreePath(meta.baseRepo, meta.path))
  ) {
    await withdrawCreatedBranch(activationBranchOrigin(meta)).catch(() => undefined);
  }
  if (options.requireDirectoryAbsent && !(await isWorktreeDirectoryAbsentOnDisk(meta.path))) {
    throw new Error('The reserved project directory changed');
  }
  await forgetReservationRef(meta, guard).catch(error => {
    if (options.strictRef) throw error;
  });
}

async function removeWorktreeForSessionInner(
  sessionId: string,
  options: RemoveWorktreeOptions,
): Promise<PrecreatedWorktreePreserveReason | null> {
  const assertWrite = options.assertWriteAllowed;
  assertWrite?.();
  let meta = store.get(sessionId);
  requirePrecreatedOwner(meta, options);
  if (!meta) return null;
  const metadataOptions = assertWrite
    ? { ...metadataOnlyWrite, assertWriteAllowed: assertWrite } : metadataOnlyWrite;
  if (meta.pendingSessionTransfer) return 'pending-transfer';
  if (meta.quarantinePath && !isExpectedQuarantinePath(meta, meta.quarantinePath)) {
    log.warn(`[worktree] preserved worktree at ${meta.path}: invalid persisted quarantine path`);
    return 'invalid-quarantine';
  }
  const hadPersistedQuarantine = Boolean(meta.quarantinePath);
  if (meta.quarantinePath) {
    const quarantineExists = await pathExists(meta.quarantinePath);
    const originalExists = await pathExists(meta.path);
    if (!quarantineExists && originalExists) {
      const repaired = clearQuarantinePath(meta);
      try {
        await store.set(sessionId, repaired, undefined, metadataOptions);
      } catch (err) {
        log.warn(
          `[worktree] failed to clear stale quarantine marker for ${meta.path}:`,
          err instanceof Error ? err.message : String(err),
        );
        return 'quarantine-failed';
      }
      meta = repaired;
    }
  }
  const removalOptions = hadPersistedQuarantine ? { ...options, preserveDirty: true } : options;
  const worktreePath = activeWorktreePath(meta);

  const guardedPaths = [...new Set([meta.path, worktreePath])];
  if (guardedPaths.some((candidate) => hasKeepSentinel(candidate))) {
    log.info(`[worktree] preserved worktree at ${worktreePath}: has ${'.worktree-keep'} sentinel`);
    return 'keep-sentinel';
  }

  const liveKeys = await loadLiveSessionPathKeys({
    contextPath: worktreePath,
    excludeSessionId: sessionId,
    isSessionRuntimeAlive: options.isSessionRuntimeAlive,
  });
  if (options.reclaimOrphanedRuntimeLeases) {
    const reclaimed = await reclaimOrphanedWorktreeRuntimeLeases(worktreePath, assertWrite);
    if (reclaimed > 0) {
      log.info(
        '[worktree] reclaimed ' + reclaimed
          + ' dead-owner runtime lease(s) for cancelled pre-created worktree at ' + worktreePath,
      );
    }
  }
  const refreshedLiveKeys = options.reclaimOrphanedRuntimeLeases
    ? await loadLiveSessionPathKeys({
      contextPath: worktreePath,
      excludeSessionId: sessionId,
      isSessionRuntimeAlive: options.isSessionRuntimeAlive,
    })
    : liveKeys;
  if (hasLiveSessionReference(meta, refreshedLiveKeys)) {
    log.info(
      `[worktree] preserved worktree at ${worktreePath}: still referenced by another live session`,
    );
    return 'live-reference';
  }

  if (!isManagedWorktreeBranchForName(meta.branch, meta.name)) {
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: registered branch ${meta.branch} ` +
        `is not a managed branch for ${meta.name}`,
    );
    return 'branch-mismatch';
  }
  if (meta.pendingCommit) {
    if (!(await canRemoveWorktree(removalOptions, worktreePath, sessionId))) return 'claimed';
    const record = options.preserveDirty ? null : await readRecycleRecord(meta.path);
    const pending = isPendingReservationRecycle(record, meta) ? record : null;
    await releaseReservedWorktreeCheckout(meta, () => assertWrite?.(), {
      requireDirectoryAbsent: pending !== null,
      strictRef: pending !== null,
    });
    if (pending) {
      await writeRecycleRecord({ ...pending, phase: 'removed', reason: undefined }, undefined, assertWrite);
    }
    await store.del(sessionId, meta, undefined, assertWrite);
    return null;
  }
  const attachedBranch = await readAttachedWorktreeBranch(worktreePath);
  if (!attachedBranch) {
    if (removalOptions.preserveDirty && (await isWorktreeDirectoryAbsentOnDisk(worktreePath, meta.path))) {
      if (!(await canRemoveWorktree(removalOptions, worktreePath, sessionId))) {
        return 'claimed';
      }
      if (!assertWrite) await gitExec(['worktree', 'prune'], meta.baseRepo).catch(() => undefined);
      if (!assertWrite) await removeWorktreeSafeDirectory(meta.baseRepo, meta.path, meta.quarantinePath);
      await store.del(sessionId, meta, undefined, assertWrite);
      options.onMissingCheckoutPruned?.();
      log.info(`[worktree] pruned stale metadata for missing pre-created worktree at ${worktreePath}`);
      return null;
    }
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: cannot confirm an attached HEAD branch`,
    );
    return 'branch-mismatch';
  }
  if (attachedBranch !== meta.branch) {
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: HEAD branch ${attachedBranch} ` +
        `does not match registered branch ${meta.branch}`,
    );
    return 'branch-mismatch';
  }

  let changedIncludeFiles: Awaited<ReturnType<typeof listChangedWorktreeIncludeFiles>>;
  try {
    changedIncludeFiles = await listChangedWorktreeIncludeFiles(meta.baseRepo, worktreePath);
  } catch (err) {
    log.warn(
      `[worktree] preserve worktree at ${worktreePath}: include-file dirty check failed`,
      err instanceof Error ? err.message : String(err),
    );
    return 'include-files-changed';
  }
  if (changedIncludeFiles.length > 0) {
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: changed included local files`,
      changedIncludeFiles.slice(0, 10).map((f) => `${f.relpath}:${f.reason}`),
    );
    return 'include-files-changed';
  }

  if (!(await canRemoveWorktree(removalOptions, worktreePath, sessionId))) return 'claimed';

  const useMultibox = meta.multibox
    ? (await probeMultiboxVersion(meta.baseRepo)).available
    : await shouldUseMultibox(meta.baseRepo, { purpose: 'remove' });

  if (removalOptions.preserveDirty && !useMultibox) {
    let ignoredFiles: string[];
    try {
      ignoredFiles = await listNonReproducibleIgnoredFiles(meta.baseRepo, worktreePath);
    } catch (err) {
      log.warn(
        `[worktree] preserve worktree at ${worktreePath}: ignored-file check failed`,
        err instanceof Error ? err.message : String(err),
      );
      return 'ignored-files';
    }
    if (ignoredFiles.length > 0) {
      log.warn(
        `[worktree] preserved worktree at ${worktreePath}: non-reproducible ignored files`,
        ignoredFiles.slice(0, 10),
      );
      return 'ignored-files';
    }
    if (!(await canRemoveWorktree(removalOptions, worktreePath, sessionId))) return 'claimed';
  }

  const finishRemoval = async (
    useIncompleteCheckoutForce: boolean,
  ): Promise<PrecreatedWorktreePreserveReason | null> => {
    if (!(await canRemoveWorktree(removalOptions, activeWorktreePath(meta), sessionId))) return 'claimed';

    let removalPath = activeWorktreePath(meta);
    let quarantinePath: string | null = meta.quarantinePath ?? null;
    const restoreQuarantine = async (): Promise<boolean> => {
      if (!quarantinePath) return true;
      const currentQuarantinePath = quarantinePath;
      try {
        await gitExec(['worktree', 'move', currentQuarantinePath, meta.path], meta.baseRepo);
        quarantinePath = null;
        try {
          await store.set(sessionId, clearQuarantinePath(meta), undefined, metadataOptions);
        } catch (err) {
          log.warn(
            `[worktree] failed to clear persisted quarantine state for ${meta.path}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
        return true;
      } catch (err) {
        log.error(
          `[worktree] failed to restore quarantined worktree ${currentQuarantinePath}:`,
          err instanceof Error ? err.message : String(err),
        );
        try {
          await store.set(sessionId, { ...meta, quarantinePath: currentQuarantinePath }, undefined, metadataOptions);
        } catch (storeErr) {
          log.error(
            `[worktree] failed to persist quarantined worktree ${currentQuarantinePath}:`,
            storeErr instanceof Error ? storeErr.message : String(storeErr),
          );
        }
        return false;
      }
    };

    const restorePreservedWorktree = async (): Promise<void> => {
      await restoreQuarantine();
    };

    const hasCurrentLiveReference = async (): Promise<boolean> => {
      const currentLiveKeys = await loadLiveSessionPathKeys({
        contextPath: removalPath,
        excludeSessionId: sessionId,
        isSessionRuntimeAlive: removalOptions.isSessionRuntimeAlive,
      });
      return hasLiveSessionReference(
        quarantinePath ? { ...meta, quarantinePath } : meta,
        currentLiveKeys,
      );
    };

    if (removalOptions.preserveDirty && !quarantinePath && (await pathExists(meta.path))) {
      const candidate = `${meta.path}.xdt-removing-${randomUUID()}`;
      try {
        await store.set(sessionId, { ...meta, quarantinePath: candidate }, undefined, metadataOptions);
        quarantinePath = candidate;
        removalPath = candidate;
        await gitExec(['worktree', 'move', meta.path, candidate], meta.baseRepo);
      } catch (err) {
        log.warn(
          `[worktree] preserve worktree at ${meta.path}: quarantine move failed`,
          err instanceof Error ? err.message : String(err),
        );
        await restoreQuarantine();
        return 'quarantine-failed';
      }

      if (!(await canRemoveWorktree(removalOptions, removalPath, sessionId))) {
        await restoreQuarantine();
        return 'claimed';
      }

      if (!useMultibox) {
        let ignoredFiles: string[];
        try {
          ignoredFiles = await listNonReproducibleIgnoredFiles(meta.baseRepo, removalPath);
        } catch (err) {
          log.warn(
            `[worktree] preserve worktree at ${removalPath}: ignored-file check failed`,
            err instanceof Error ? err.message : String(err),
          );
          await restoreQuarantine();
          return 'ignored-files';
        }
        if (ignoredFiles.length > 0) {
          log.warn(
            `[worktree] preserved worktree at ${removalPath}: non-reproducible ignored files`,
            ignoredFiles.slice(0, 10),
          );
          await restoreQuarantine();
          return 'ignored-files';
        }
      }
      if (useIncompleteCheckoutForce && (await isIncompleteCheckoutWorktreeDirty(removalPath, assertWrite))) {
        log.info(
          `[worktree] preserved worktree at ${removalPath}: uncommitted changes appeared before removal`,
        );
        await restoreQuarantine();
        return 'dirty';
      }
      if (!(await canRemoveWorktree(removalOptions, removalPath, sessionId))) {
        await restoreQuarantine();
        return 'claimed';
      }
    }

    if (await hasCurrentLiveReference()) {
      log.info(
        `[worktree] preserved worktree at ${removalPath}: another session referenced it before removal`,
      );
      await restorePreservedWorktree();
      return 'live-reference';
    }

    try {
      const removeArgs = useMultibox
        ? buildMultiboxRemoveArgs(removalPath)
        : useIncompleteCheckoutForce
          ? ['worktree', 'remove', '--force', removalPath]
          : ['worktree', 'remove', removalPath];
      if (useMultibox) {
        await reapAbandonedWorktreeRuntimeLeases(removalPath, assertWrite);
        await gitExec(removeArgs, meta.baseRepo, { extraEnv: buildMultiboxGitEnv() });
      } else {
        await gitExec(removeArgs, meta.baseRepo);
      }
    } catch (error) {
      log.warn('[worktree] pre-created removal failed; preserving', error instanceof Error ? error.message : String(error));
      await restoreQuarantine();
      return 'remove-failed';
    }
    try {
      await fs.lstat(removalPath);
      return 'remove-failed';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'remove-failed';
    }
    if (!assertWrite) await removeWorktreeSafeDirectory(meta.baseRepo, meta.path, meta.quarantinePath, removalPath);
    await store.del(sessionId, meta, undefined, assertWrite);
    clearBackgroundCheckoutFailure(sessionId);
    return null;
  };

  let useIncompleteCheckoutForce = false;
  const inspection = assertWrite ? await inspectWorktreeStatus(worktreePath) : undefined;
  if (inspection?.status === 'error' || inspection?.status === 'timed-out') return 'dirty';
  if (inspection ? inspection.status !== 'clean' : await isWorktreeDirty(worktreePath)) {
    if (!meta.backgroundCheckoutPending || (await isIncompleteCheckoutWorktreeDirty(worktreePath, assertWrite))) {
      log.info(`[worktree] pre-created worktree at ${worktreePath} has uncommitted changes; preserving`);
      return 'dirty';
    }
    useIncompleteCheckoutForce = true;
  }
  return finishRemoval(useIncompleteCheckoutForce);
}

export type DiscardPrecreatedWorktreeResult =
  | { status: 'absent' }
  | { status: 'path-mismatch' }
  | { status: 'preserved'; reason?: PrecreatedWorktreePreserveReason }
  | { status: 'discarded'; branchDeleted: boolean };

export async function cancelPrecreatedWorktree(
  sessionId: string,
  locator: { path?: string; recoveryKey?: string },
  options: PrecreatedRemoveOptions & { recycle?: (meta: WorktreeMeta) => Promise<boolean> },
): Promise<DiscardPrecreatedWorktreeResult> {
  const assertWrite = options.assertWriteAllowed;
  assertWrite?.();
  const active = activePrecreatedCreates.get(sessionId);
  if (active && (!options.ownerId || active.owner.dataOwnerId === options.ownerId)
    && matchesActivePrecreatedCreate(active, locator)) {
    if (!options.canRemove || !(await options.canRemove())) {
      return { status: 'preserved', reason: 'claimed' };
    }
    if (
      activePrecreatedCreates.get(sessionId) === active
      && matchesActivePrecreatedCreate(active, locator)
    ) {
      assertWrite?.();
      worktreeManagerPorts().sealPrecreatedSessionCancellation(sessionId, options.ownerId);
      active.controller.abort();
    }
  }
  return withPrecreatedWorktreeOperationQueue(
    sessionId,
    async () => {
      const meta = readAfterWait(sessionId, options);
      requirePrecreatedOwner(meta, options);
      if (meta && (locator.recoveryKey !== undefined
        ? meta.recoveryKey !== locator.recoveryKey
        : !locator.path || (path.resolve(meta.path) !== path.resolve(locator.path)
          && (!meta.quarantinePath || path.resolve(meta.quarantinePath) !== path.resolve(locator.path))))) {
        return { status: 'path-mismatch' };
      }
      if (meta?.ephemeral) return { status: 'preserved', reason: 'ephemeral' };
      if (!options.canRemove || !(await options.canRemove())) {
        return { status: 'preserved', reason: 'claimed' };
      }
      assertWrite?.();
      worktreeManagerPorts().sealPrecreatedSessionCancellation(sessionId, options.ownerId);
      if (meta && options.recycle) {
        if (activeBackgroundCheckouts.has(sessionId) &&
            !(await abortAndAwaitBackgroundCheckout(sessionId, meta.path, PRECREATED_CHECKOUT_WAIT_MS))) {
          return { status: 'preserved', reason: 'in-progress' };
        }
        const current = readAfterWait(sessionId, options);
        requirePrecreatedOwner(current, options);
        if (!current) return { status: 'absent' };
        if (current.generation !== meta.generation || current.recoveryKey !== meta.recoveryKey || current.path !== meta.path) {
          return { status: 'path-mismatch' };
        }
        assertWrite?.();
        return await options.recycle(current)
          ? { status: 'discarded', branchDeleted: false }
          : { status: 'preserved' };
      }
      return meta
        ? discardPrecreatedWorktree(sessionId, meta.path, {
          ...options,
          reclaimOrphanedRuntimeLeases: true,
        })
        : { status: 'absent' };
    },
    {
      waitMs: PRECREATED_QUEUE_WAIT_MS,
      onWaitTimeout: () => ({ status: 'preserved', reason: 'in-progress' }),
      assertWriteAllowed: assertWrite,
    },
  );
}
export function assertPrecreatedSessionNotCancelled(sessionId: string): void {
  worktreeManagerPorts().assertPrecreatedSessionNotCancelled(sessionId);
}

export async function discardPrecreatedWorktreeByRecoveryKey(
  sessionId: string,
  recoveryKey: string,
  options: PrecreatedRemoveOptions = {},
): Promise<DiscardPrecreatedWorktreeResult> {
  options.assertWriteAllowed?.();
  const active = activePrecreatedCreates.get(sessionId);
  if (active && (!options.ownerId || active.owner.dataOwnerId === options.ownerId)
    && matchesActivePrecreatedCreate(active, { recoveryKey })) {
    if (!options.canRemove || (await options.canRemove())) {
      if (
        activePrecreatedCreates.get(sessionId) === active
        && matchesActivePrecreatedCreate(active, { recoveryKey })
      ) {
        options.assertWriteAllowed?.();
        active.controller.abort();
      }
    }
  }
  return withPrecreatedWorktreeOperationQueue(
    sessionId,
    async () => {
      const meta = readAfterWait(sessionId, options);
      requirePrecreatedOwner(meta, options);
      if (!meta) return { status: 'absent' };
      if (!meta.recoveryKey || meta.recoveryKey !== recoveryKey) {
        return { status: 'path-mismatch' };
      }
      return discardPrecreatedWorktree(sessionId, meta.path, {
        ...options,
        reclaimOrphanedRuntimeLeases: options.reclaimOrphanedRuntimeLeases ?? true,
      });
    },
    {
      waitMs: PRECREATED_QUEUE_WAIT_MS,
      onWaitTimeout: () => ({ status: 'preserved', reason: 'in-progress' }),
      assertWriteAllowed: options.assertWriteAllowed,
    },
  );
}

export async function discardPrecreatedWorktree(
  sessionId: string,
  expectedPath: string,
  options: PrecreatedRemoveOptions = {},
): Promise<DiscardPrecreatedWorktreeResult> {
  options.assertWriteAllowed?.();
  const meta = store.get(sessionId);
  requirePrecreatedOwner(meta, options);
  if (!meta) return { status: 'absent' };
  const expected = path.resolve(expectedPath);
  const matchesRegisteredPath =
    path.resolve(meta.path) === expected ||
    (meta.quarantinePath !== undefined && path.resolve(meta.quarantinePath) === expected);
  if (!matchesRegisteredPath) {
    return { status: 'path-mismatch' };
  }
  if (meta.ephemeral) return { status: 'preserved', reason: 'ephemeral' };

  if (activeBackgroundCheckouts.has(sessionId)) {
    const guardedPaths = [...new Set([meta.path, activeWorktreePath(meta)])];
    if (guardedPaths.some((candidate) => hasKeepSentinel(candidate))) {
      return { status: 'preserved', reason: 'keep-sentinel' };
    }
    if (options.canRemove && !(await options.canRemove())) {
      return { status: 'preserved', reason: 'claimed' };
    }
    options.assertWriteAllowed?.();
    if (!(await abortAndAwaitBackgroundCheckout(sessionId, meta.path, PRECREATED_CHECKOUT_WAIT_MS))) {
      return { status: 'preserved', reason: 'in-progress' };
    }
  }

  let checkoutMissing = false;
  const preserveReason = await removePrecreatedWorktreeWithReason(sessionId, {
    ...options,
    preserveDirty: true,
    onMissingCheckoutPruned: () => { checkoutMissing = true; },
  });
  if (readAfterWait(sessionId, options)) {
    return {
      status: 'preserved',
      ...(preserveReason ? { reason: preserveReason } : {}),
    };
  }

  const isGeneratedBranch = !checkoutMissing && isManagedWorktreeBranchForName(meta.branch, meta.name);
  let branchTipToDelete: string | null = null;
  if (isGeneratedBranch) {
    try {
      const branchRef = `refs/heads/${meta.branch}`;
      const { stdout: branchTip } = await gitExec(
        ['rev-parse', '--verify', `${branchRef}^{commit}`],
        meta.baseRepo,
      );
      const source = await resolveWorktreeSource(meta.baseRepo, meta.sourceBranch);
      if (source) {
        const { stdout } = await gitExec(
          ['rev-list', '--count', `${source.ref}..${branchRef}`],
          meta.baseRepo,
        );
        if (stdout.trim() === '0' && branchTip.trim()) {
          branchTipToDelete = branchTip.trim();
        }
      }
    } catch {
      branchTipToDelete = null;
    }
  }

  let branchDeleted = false;
  if (branchTipToDelete) {
    try {
      branchDeleted = await deleteUnclaimedBranch(meta.baseRepo, meta.branch, branchTipToDelete);
    } catch (err) {
      log.warn(
        `[worktree] discarded pre-created directory but preserved branch ${meta.branch}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return { status: 'discarded', branchDeleted };
}

export async function reclaimFailedCreateResidue(
  sessionId: string,
  locator: { path?: string; recoveryKey?: string },
  options: { assertWriteAllowed: () => void; ownerId: string },
): Promise<DiscardPrecreatedWorktreeResult | null> {
  options.assertWriteAllowed();
  if (activePrecreatedCreates.has(sessionId)) return null;
  const matchesLocator = (meta: WorktreeMeta) => (locator.recoveryKey !== undefined
    ? meta.recoveryKey === locator.recoveryKey
    : locator.path !== undefined && path.resolve(meta.path) === path.resolve(locator.path));
  return withPrecreatedWorktreeOperationQueue(sessionId, async () => {
    const meta = store.getForRead(sessionId);
    if (!meta || !matchesLocator(meta)) return null;
    const generation = await failedCreateResidueGeneration(meta, options.ownerId, meta.recoveryKey);
    if (!generation) return null;
    return withWorktreeResourceLock(meta.path, async (): Promise<DiscardPrecreatedWorktreeResult | null> => {
      if (store.getForRead(sessionId)?.generation !== generation
        || !(await isWorktreeDirectoryAbsentOnDisk(meta.path))) {
        return null;
      }
      await store.del(sessionId, meta, undefined, options.assertWriteAllowed);
      if (store.getForRead(sessionId)?.generation === generation) return null;
      clearBackgroundCheckoutFailure(sessionId);
      return { status: 'discarded', branchDeleted: false };
    }, undefined, options.assertWriteAllowed);
  }, {
    waitMs: PRECREATED_QUEUE_WAIT_MS,
    onWaitTimeout: () => null,
    assertWriteAllowed: options.assertWriteAllowed,
  });
}

async function canRemoveWorktree(
  options: RemoveWorktreeOptions,
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  if (!options.canRemove) return true;
  try {
    const allowed = await options.canRemove();
    if (!allowed) {
      log.info(
        `[worktree] preserved worktree at ${worktreePath}: session ${sessionId} is no longer removable`,
      );
    }
    return allowed;
  } catch (err) {
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: remove guard failed`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}
