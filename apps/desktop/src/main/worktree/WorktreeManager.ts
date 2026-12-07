import { detectCwd } from './detectCwd.js';
export { detectCwd } from './detectCwd.js';
/**
 * worktree-parallel-sessions M1: 主入口。
 *
 * 所有 git/fs/store 操作的唯一编排者。renderer 通过 IPC 调用 createWorktree /
 * detectCwd / suggestName / listBranches / getForSession / listAll / reveal,
 * 都收口到这里。
 *
 * removeWorktreeForSession 不暴露通用删除 IPC；唯一远程例外是
 * discardPrecreatedWorktree，它只回收「会话尚未落库」且 path 或 recoveryKey 与创建
 * 记录精确匹配的预创建 worktree，调用方还必须注入实时 ownership guard。
 */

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
import { refreshSelectedDefaultSource } from './freshBase';
import { classifyError, type ClassifyInput } from './errorClassifier';
import {
  gitExec,
  GitExecError,
  type GitExecOpts,
  globalSafeDirectoryLockPath,
  safeDirectorySpellings,
} from './gitExec';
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
import { OperationBudget, SnapshotOperationDeadlineError, operationWait } from '../utils/operationBudget';
import type { WorktreeRemovalPreview } from '../../shared/worktreeRecycle';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { listRecycleRecords } from './recycleJournal';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import { withWorktreeRestoreMutation } from './restoreLock';
import { worktreeManagerPorts } from './WorktreeManagerPorts.js';
import {
  _clearAllBackgroundCheckoutFailuresForTests,
  clearBackgroundCheckoutFailure,
  getBackgroundCheckoutFailure,
  recordBackgroundCheckoutFailure,
} from './backgroundCheckoutFailure';
import { withWorktreeResourceLock } from './resourceLock';
import { withCheckoutQueue, withMultiboxHeavyOpQueue, withRepoWorktreeQueue } from './worktreeConcurrency';
import {
  acquireWorktreeRuntimeLease,
  recordWorktreeRuntimeLeaseChild,
  reclaimOrphanedWorktreeRuntimeLeases,
  releaseWorktreeRuntimeLease,
} from './runtimeLeases';
import * as store from './worktreeStore.js';
import { createLogger } from '../logger';
import { getDbClient } from '../localDb/client/current';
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
  WorktreeMeta,
} from './types';

// ── 内部辅助 ───────────────────────────────────────────────────────────────

function classifyAny(err: unknown): ClassifyInput {
  if (err instanceof GitExecError) {
    return {
      stderr: err.stderr,
      exitCode: err.exitCode,
      cause: err.cause ?? err,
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

// Checkout and quarantine markers do not own the session's canonical path.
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

/**
 * 在持有全局 safe.directory 跨进程锁的前提下, 按精确值移除一组路径的 safe.directory
 * 条目(#2627)。每个目标按 safeDirectorySpellings 展开成「规范化 + 原生」两种拼写逐一
 * --unset-all(Windows 上 add 写 C:/...、历史条目可能写 C:\..., 只删一种会残留另一种)。
 * 返回实际成功清理或本就不存在(exit 5)的目标; 其余失败仅告警、不算已清理, 由调用方
 * 决定是否落盘推迟到下次启动再试。
 */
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
        // exit 5 = 该值本就不存在(常见:正常创建从未写 safe.directory), 无需告警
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

/**
 * 计算一组候选路径需要精确清理的全部 safe.directory 拼写:
 *   - 逻辑拼写: meta 里记录的 path.join 产物;
 *   - 物理拼写: baseRepo 是 symlink/junction 时, git 在 dubious-ownership 报错里
 *     给的是 realpath 后的物理路径, ensureGlobalSafeDirectory 写的正是这个值,
 *     只按逻辑拼写会漏删 —— 用 fs.realpath(baseRepo) + 相对后缀补出物理拼写。
 * 每种拼写再经 safeDirectorySpellings 展开正/反斜杠两种形式。
 */
async function resolveSafeDirectorySpellings(
  candidates: Iterable<string>,
  baseRepo: string,
): Promise<string[]> {
  const spellings = new Set<string>();
  let physicalBase: string | null = null;
  try {
    physicalBase = await fs.realpath(baseRepo);
  } catch {
    physicalBase = null; // baseRepo 解析不到时只清逻辑拼写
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

/**
 * 删除/归档成功后, 清理该 worktree 路径残留在全局 git config 里的 safe.directory
 * 条目(#2627)。只按精确值移除, 不触碰用户其它仓库的手动配置; 失败仅日志, 不影响
 * 删除主流程。传入本次删除涉及的所有候选路径:原始 path + 已持久化的 quarantinePath
 * + 本轮实际 removalPath —— 其中 removalPath 可能是 preserveDirty 现场生成的
 * `.xdt-removing-*` 目录, 它在 ignored-file 扫描 / 所有权复核时触发过 gitExec 的
 * 按需 safe.directory, 必须一并清理, 否则会永久残留。
 *
 * 写前日志: 先把全部拼写(逻辑 + 物理)落盘到 pendingSafeDirectoryCleanups, 再执行
 * 精确 --unset-all, 成功后只移除已清理的那部分。调用方保证在 store.del(sessionId)
 * **之前**调用本函数 —— 这样即便进程在本函数与 store.del 之间崩溃, 队列里仍有这份
 * 路径, 启动对账还能补清; 反过来(先删元数据再落盘)一旦崩溃就永久丢路径。
 *
 * 与 gitExec 的 ensureGlobalSafeDirectory(--add)共用同一把跨进程锁: 两种写操作必须
 * 串行, 否则并发写全局 config 会因 .gitconfig.lock 冲突失败。拿不到锁时不无锁
 * --unset-all, 候选路径已在前一步入队, 留给启动对账补清。
 */
async function removeWorktreeSafeDirectory(
  baseRepo: string,
  ...paths: (string | null | undefined)[]
): Promise<void> {
  const candidates = new Set(
    paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
  );
  if (candidates.size === 0) return;

  const spellings = await resolveSafeDirectorySpellings(candidates, baseRepo);

  // 写前日志: 在 store.del 之前先持久化清理意图。
  try {
    await store.addPendingSafeDirectoryCleanups(spellings);
  } catch (err) {
    // 落盘失败只是丢失「崩溃后补清」的机会, 不能反向中断删除主流程; 继续尝试即时清理。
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

/**
 * 计算当前仍被活跃 worktree 占用的全部 safe.directory 拼写。对账清理前用于区分
 * 「孤儿条目」与「路径已被同名新 worktree 复用」: 删除把路径留在待办队列后, 同名
 * 预创建 worktree 可能重建并依赖(或重新 add)同一 safe.directory 值, 此时旧待办
 * 绝不能再 --unset-all(会删掉新条目, 让 Agent 在异所有权环境再次报 dubious
 * ownership)。git config 条目本身没有代际信息, store 的活跃 meta 是唯一权威。
 */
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

/**
 * 启动期对账: 补清 removeWorktreeSafeDirectory 因拿不到锁(或 --unset-all 失败)而
 * 落盘的 safe.directory 残留路径。成功(exit 0)或本就不存在(exit 5)的路径从 store
 * 移除; 仍失败的留待下次启动。fire-and-forget, 不阻塞启动。
 *
 * 清理前先剔除仍被活跃 worktree 占用的路径(同名复用场景): 这些待办已作废——条目
 * 归新一代 worktree 所有, 由它自己的删除流程负责, 这里只出队不清理。占用判定必须
 * 在**持锁临界区内**重估: 快照算在锁外时, 两个 Cindy 实例重叠的场景下, 新 worktree
 * 可以在快照之后、拿到锁之前认领待办路径, 锁内照删就复现误删新条目的问题。
 */
export async function reconcilePendingSafeDirectoryCleanups(): Promise<void> {
  const pending = store.getPendingSafeDirectoryCleanups();
  if (pending.length === 0) return;

  const { cleaned, reclaimed } = await withCrossProcessLock(
    globalSafeDirectoryLockPath(),
    { label: 'git-safe-directory', waitMs: 1_000 },
    async (status) => {
      if (!status.held) return { cleaned: [] as string[], reclaimed: [] as string[] };
      // 持锁后重估占用: 确保不被快照与持锁之间认领路径的新 worktree 抢先。
      const inUse = await computeInUseSafeDirectorySpellings();
      const targets = pending.filter((p) => !inUse.has(p));
      const reclaimedNow = pending.filter((p) => inUse.has(p));
      const cleanedNow = await unsetSafeDirectoryEntriesLocked(targets);
      return { cleaned: cleanedNow, reclaimed: reclaimedNow };
    },
  );

  // 复用路径的旧待办作废: 只出队, 不动 git config(条目归新 worktree)。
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
  recoveryKey?: string;
  worktreePath?: string;
}
const activePrecreatedCreates = new Map<string, ActivePrecreatedCreate>();
/** Bounded wait (< 60s device-link discard timeout) so a stuck create returns in-progress instead of timing out as offline. */
const PRECREATED_QUEUE_WAIT_MS = 40_000;
/** Wait briefly for Desktop's staged background checkout to release its lease before discarding. */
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

/**
 * recoveryKey 创建与按键回收必须按 sessionId 串行：手机可能在 create 回包前退出并
 * 很快重连，若回收在 create 最后的 store.set 之前把“暂时 absent”当成功，create
 * 随后仍会落下一份已失去手机账本的孤儿记录。
 */
async function withPrecreatedWorktreeOperationQueue<T>(
  sessionId: string,
  fn: () => Promise<T>,
  options?: { waitMs?: number; onWaitTimeout?: () => T },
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
  precreatedWorktreeOperationQueues.set(sessionId, queued);

  await previous.catch(() => {});
  try {
    return await worktreeManagerPorts().withPrecreatedSessionOperationLock(sessionId, fn);
  } finally {
    releaseCurrent();
    if (precreatedWorktreeOperationQueues.get(sessionId) === queued) {
      precreatedWorktreeOperationQueues.delete(sessionId);
    }
  }
}

// ── 公共 API ───────────────────────────────────────────────────────────────

/**
 * 探测 cwd 状态: 是否 git repo / 是否在 worktree 内 / git 是否可用 / 当前分支 / repo root
 */

/**
 * 列出 baseRepo 的所有本地分支 + 当前分支。
 * 用 `git branch --format=%(refname:short)` 拿干净的分支列表。
 */
export async function listBranches(baseRepo: string, exec = gitExec): Promise<ListBranchesResp> {
  const { stdout } = await exec(['branch', '--format=%(refname:short)'], baseRepo);
  const branches = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  let current = '';
  try {
    const { stdout: cur } = await exec(['rev-parse', '--abbrev-ref', 'HEAD'], baseRepo);
    current = cur.trim();
  } catch {
    // ignore
  }
  return { branches, current };
}

/**
 * 把 ref(如 HEAD)解析为 commit SHA;repoDir 可以是主仓根或 linked worktree
 * 路径。解析失败返回 null(调用方自行回退)。
 */
export async function revParseCommit(repoDir: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${ref}^{commit}`], repoDir);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * 列出已被本仓库占用的名字: store 里 sessionId → name + 当前/历史托管分支去前缀。
 * 用于 nameGenerator 冲突避让 + create 阶段二次校验。
 */
interface WorktreeNameReadSources {
  exec: typeof gitExec;
  entries: readonly WorktreeMeta[];
  recycleRecords: typeof listRecycleRecords;
}

async function getTakenNames(baseRepo: string, sources?: WorktreeNameReadSources): Promise<string[]> {
  const taken = new Set<string>();
  // store
  for (const meta of sources?.entries ?? store.getAll()) {
    if (meta.baseRepo === baseRepo || path.resolve(meta.baseRepo) === path.resolve(baseRepo)) {
      taken.add(meta.name);
    }
  }
  // Reserve names of in-progress/paused recycles and restorable removed snapshots so a new
  // worktree does not collide with an archived worktree whose zero-commit branch was cleaned up.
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
    // ignore — journal unavailable must not block worktree creation
  }
  // 本地与 origin tracking 分支都纳入占用判定：否则本地无 xdt/foo、
  // 远端尚有 origin/xdt/foo 时又新建 cindy/foo，回收后会出现双候选歧义。
  // 必须保留完整 ref namespace；短名 `origin/cindy` 既可能是本地
  // refs/heads/origin/cindy，也可能是 refs/remotes/origin/cindy，不能靠字符串去前缀猜。
  let branchesOutput: string;
  try {
    ({ stdout: branchesOutput } = await (sources?.exec ?? gitExec)(
      ['branch', '--all', '--format=%(refname)'],
      baseRepo,
    ));
  } catch (error) {
    if (sources) throw error;
    // ignore — 拿不到 git 分支时仅用 store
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
    // 本地 current-prefix 后代 ref 会在 refs/heads 下真实阻塞父级，需预留首段；
    // origin tracking refs 与本地 heads 分属不同 namespace，仅精确托管分支参与占用。
    const reservedName = isLocal
      ? getManagedWorktreeReservedName(branch)
      : getManagedWorktreeNameFromBranch(branch);
    if (reservedName) taken.add(reservedName);
  }
  return [...taken];
}

/**
 * 给 worktree 创建表单用的"建议名"。已避让 baseRepo 内已用名字。
 */
export async function suggestName(baseRepo: string, sources?: WorktreeNameReadSources): Promise<string> {
  const taken = await getTakenNames(baseRepo, sources);
  return generateUniqueName(taken);
}

/** Pool 与完整创建流程共用的显式名称避让入口。 */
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

/**
 * Look up Multibox-provided engine environment variables (e.g. `UNITY_PROJECT_PATH`)
 * for a registered session worktree. Fail-soft when the store is not yet configured.
 */
export function getMultiboxEnvForSession(sessionId: string): Record<string, string> | undefined {
  try {
    const env = store.get(sessionId)?.multiboxEnv;
    return env && Object.keys(env).length > 0 ? { ...env } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Look up Multibox-provided engine environment variables for a working directory
 * equal to or inside any registered worktree. Fail-soft when the store is unavailable.
 */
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

// ── 性能优化: deferred checkout (对齐 CC Desktop) ──────────────────────────

/**
 * stageCheckout 阶段拉取的"agent 启动必读"文件白名单。
 *
 * 设计逻辑(对齐 CC Desktop 的 xIn 数组):
 *   - 这些是 agent 启动 / 初始化时立刻读的文件;
 *   - 其余 working tree 在后台异步 checkout;
 *   - SDK 工具 (Read/Edit/Bash) 走 git plumbing 时不依赖物理文件存在,
 *     所以即使后台 checkout 没完成, agent 也能正常工作。
 *
 * xdt-maker 比 CC Desktop 多一个 .sivi(Sivi Studio 的 souls/skills 配置)。
 */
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

/** Verify sparse inheritance before any command can populate the new worktree. */
async function hasInheritedSparseCheckout(
  baseRepo: string,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const config = ['config', '--get', '--bool', '--default', 'false', 'core.sparseCheckout'];
  const opts = signal ? { signal } : undefined;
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

/**
 * stageCheckout: 仅 checkout 白名单中的关键文件, 后台并行跑全 checkout。
 *
 * 返回:
 *   - 调用方 await 这个函数, 拿到 fullCheckoutPromise(后台全 checkout 的句柄)
 *   - 检出曾排队时，调用方在交出可写目录前等待 fullCheckoutPromise
 *   - 调用方应 .catch(()=>{}) 防止 unhandled rejection
 */
async function stageCheckout(
  worktreePath: string,
  onCheckoutChildSpawn: (pid: number) => void,
  signal: AbortSignal,
  requireSelectiveCheckout: () => boolean,
  onQueueWaitStart: () => void,
): Promise<{ fullCheckoutPromise: Promise<void> }> {
  const t0 = Date.now();
  throwIfCreateAborted(signal);

  // 1. 找出白名单中实际存在于 HEAD 的路径(没的就跳过, 避免 git checkout 报错)。
  //    必须在 **worktree** 里解析 HEAD(= 新分支/sourceBranch 的树),不能用
  //    baseRepo 的当前 checkout:sourceBranch 可能是刚 fetch 的远端默认分支,
  //    与 baseRepo 本地 HEAD 相差可以很远——规则文件只存在于新基底时,按旧树
  //    枚举会漏检,agent 就会在 AGENTS.md/CLAUDE.md 落盘前启动。
  let existingPaths: string[] = [];
  try {
    const { stdout } = await gitExec(
      ['ls-tree', '--name-only', 'HEAD', '--', ...STAGE_CHECKOUT_PATHS],
      worktreePath,
      { onSpawn: onCheckoutChildSpawn, ...(signal ? { signal } : {}) },
    );
    existingPaths = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch (err) {
    throwIfCreateAborted(signal);
    if (requireSelectiveCheckout()) throw err;
    // ls-tree 失败极罕见(空仓库才会), 直接跳过 stageCheckout
    log.warn(
      `[stageCheckout] ls-tree failed for ${worktreePath}, skipping selective checkout:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  throwIfCreateAborted(signal);
  // 新 worktree 还没有子模块的 gitdir。两个阶段都只检出父仓库，避免继承的
  // submodule.recurse 在 Git 写完索引前中断 checkout。
  // 2. 选择性 checkout 白名单文件(同步, 用户可见)
  if (existingPaths.length > 0) {
    try {
      await withCheckoutQueue(() => gitExec(
        ['checkout', '--no-recurse-submodules', 'HEAD', '--', ...existingPaths],
        worktreePath,
        { disableAutoMaintenance: true, extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }, onSpawn: onCheckoutChildSpawn, ...(signal ? { signal } : {}) },
      ), signal, onQueueWaitStart);
      log.info(
        `[stageCheckout] selective checkout done in ${Date.now() - t0}ms (${existingPaths.length} paths)`,
      );
    } catch (err) {
      if (err instanceof GitExecError && err.cleanupUnconfirmed) throw err;
      throwIfCreateAborted(signal);
      if (requireSelectiveCheckout()) throw err;
      log.warn(
        `[stageCheckout] selective checkout failed for ${worktreePath}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  throwIfCreateAborted(signal);
  // 3. 后台跑全 checkout: 排除已 checkout 的目录避免重复 / 覆盖
  //    (单文件如 CLAUDE.md 即使重复 checkout 也无害, 不需要 exclude)
  //    LC_ALL=C 让 git 报错文案一致, 便于解析; GIT_TERMINAL_PROMPT=0 避免主进程无 TTY 时挂死。
  const bgT0 = Date.now();
  const fullCheckoutPromise = withCheckoutQueue(() => gitExec(
    [
      'checkout', '--no-recurse-submodules', 'HEAD', '--', '.',
      ':(exclude).claude', ':(exclude).sivi',
    ],
    worktreePath,
    {
      disableAutoMaintenance: true,
      extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
      onSpawn: onCheckoutChildSpawn,
      ...(signal ? { signal } : {}),
    },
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
      // 把错误重抛, 调用方可 .catch 接收(但 createWorktree 不 await)
      throw err;
    });

  return { fullCheckoutPromise };
}

// ── createWorktree 核心 ────────────────────────────────────────────────────

interface CreatedSnapshot {
  /** 已 mkdirp 的父目录(dirname). 若 worktree add 失败需要清理。 */
  parentEnsured?: string;
  /** git worktree add 已成功执行(此时 worktree path 真实存在)。 */
  worktreeAdded?: { path: string; baseRepo: string; multibox?: boolean };
  /** Wait for writers before any failed-create rollback, even when metadata was never published. */
  backgroundCheckout?: Promise<void>;
  /** Abort an in-flight staged checkout during failed-create rollback so it does not stall cleanup. */
  backgroundCheckoutAbort?: AbortController;
  /** Native worktree add creates an empty index before any checkout can acquire a slot. */
  checkoutIncomplete?: boolean;
  /** Keep the lease and the worktree until an unconfirmed Git writer has exited. */
  checkoutCleanupUnconfirmed?: boolean;
}

async function rollbackPartialCreate(snap: CreatedSnapshot): Promise<void> {
  // An unpublished record cannot be found by recovery-key discard later. Abort
  // and wait for its checkout writer before the failed-create rollback returns.
  snap.backgroundCheckoutAbort?.abort();
  await snap.backgroundCheckout?.catch(() => undefined);
  // A failed create may already have launched checkout or acquired a task reference.
  if (snap.worktreeAdded && !snap.checkoutCleanupUnconfirmed) {
    const { path: wp, baseRepo, multibox } = snap.worktreeAdded;
    try {
      await withWorktreeResourceLock(wp, async () => {
        if (hasKeepSentinel(wp) || hasLiveSessionReference({ path: wp }, await loadLiveSessionPathKeys())) return;
        // A Multibox worktree's ignored files were all cloned from the base checkout earlier in
        // this same, never-published create (engine caches: often 100k+ files, tens of GB), so
        // the byte-by-byte comparison would only hold this repository's create queue for hours.
        if (!multibox && (await listNonReproducibleIgnoredFiles(baseRepo, wp)).length > 0) return;
        if (!multibox && snap.checkoutIncomplete) {
          if (await isIncompleteCheckoutWorktreeDirty(wp)) return;
          // Quarantine the worktree before `--force` removal so concurrent writes to
          // the original path cannot race the final dirty check.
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
            const liveKeys = await loadLiveSessionPathKeys();
            if (
              hasKeepSentinel(quarantinePath)
              || hasLiveSessionReference({ path: wp, quarantinePath }, liveKeys)
              || (await listNonReproducibleIgnoredFiles(baseRepo, quarantinePath)).length > 0
              || (await isIncompleteCheckoutWorktreeDirty(quarantinePath))
            ) {
              await restoreQuarantine();
              return;
            }
            await gitExec(['worktree', 'remove', '--force', quarantinePath], baseRepo);
          } catch (quarantineErr) {
            log.warn(
              `[worktree] rollback quarantined remove failed for ${quarantinePath}:`,
              quarantineErr instanceof Error ? quarantineErr.message : String(quarantineErr),
            );
            await restoreQuarantine();
          }
          return;
        }
        // Both forms refuse dirty worktrees without force.
        if (multibox) {
          await gitExec(buildMultiboxRemoveArgs(wp), baseRepo, { extraEnv: buildMultiboxGitEnv() });
        } else {
          await gitExec(['worktree', 'remove', wp], baseRepo);
        }
      });
    } catch (err) {
      log.warn(
        `[worktree] rollback git worktree remove failed for ${wp}:`,
        err instanceof Error ? err.message : String(err),
      );
      // Never force through Git's last dirty/locked check during compensation.
    }
  }
  // parentEnsured 不清理 — 托管 worktree 根目录本身留着没坏处, 下次复用
}

const CLAUDE_COPY_EXCLUDED_TOP_LEVEL_DIRS = new Set(['worktrees']);

export interface CopyClaudeSiviDirsOptions {
  /** 默认覆盖目标文件；恢复快照后可关闭，避免覆盖用户刚还原的配置。 */
  overwriteExisting?: boolean;
}

interface CopyDirOptions extends CopyClaudeSiviDirsOptions {
  /** Top-level children under src that should not be copied. */
  excludeTopLevelDirs?: ReadonlySet<string>;
  /** 仓库根相对(posix 分隔)路径黑名单:命中的文件不复制(受控内容由 checkout 提供)。 */
  skipRepoRelPaths?: ReadonlySet<string>;
  /** 计算 skipRepoRelPaths 相对路径所用的仓库根。 */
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

async function copyRelocatedSymlink(
  srcPath: string,
  destPath: string,
  repoRoot: string,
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
    await fs.unlink(destPath);
  }
  if (!existing) await fs.mkdir(destParent, { recursive: true });
  await fs.symlink(copiedTarget, destPath);
  return true;
}

export async function copyDirIfExists(
  src: string,
  dest: string,
  opts?: CopyDirOptions,
): Promise<void> {
  try {
    const stat = await fs.stat(src);
    if (!stat.isDirectory()) return;
  } catch {
    return; // 不存在就跳过
  }
  // Precompute ancestor directories of protected tracked paths so a non-directory entry
  // (e.g. a baseRepo skill symlink `.claude/skills/foo -> ../../.agents/skills/foo`)
  // never overwrites a tracked directory (`.claude/skills/foo/SKILL.md`) in the new worktree.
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
  await fs.cp(src, dest, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    errorOnExist: false,
    force: true,
    filter: async (srcPath, destPath) => {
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
        return !(await copyRelocatedSymlink(srcPath, destPath, opts.repoRoot));
      }
      return true;
    },
  });
}

/**
 * .claude/.sivi 下应受保护(复制时跳过)的受控文件集(仓库根相对路径,posix 分隔),
 * 取两个来源的**并集**:
 *  - baseRepo 索引的跟踪文件:上游已删除的也要保护,不把旧文件补回新基底;
 *  - 目标 worktree HEAD 树(= sourceBranch)的文件:baseRepo 尚未跟踪、sourceBranch
 *    已开始跟踪的场景必须靠它——否则本地未跟踪的同名旧配置会覆盖新基底刚检出的
 *    受控内容并立刻 dirty。
 * 单侧查询失败按空集处理(fail-open,最坏退回全量复制的旧行为)。
 */
async function listProtectedClaudeSiviPaths(
  baseRepo: string,
  worktreePath: string,
): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  try {
    const { stdout } = await gitExec(['ls-files', '-z', '--', '.claude', '.sivi'], baseRepo);
    for (const p of stdout.split('\0')) if (p) out.add(p);
  } catch {
    /* fail-open */
  }
  try {
    const { stdout } = await gitExec(
      ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', '.claude', '.sivi'],
      worktreePath,
    );
    for (const p of stdout.split('\0')) if (p) out.add(p);
  } catch {
    /* fail-open */
  }
  return out;
}

/**
 * git worktree add 参数(导出仅供单测断言)。--no-track 是分支边界约束:sourceBranch
 * 现在常是远端跟踪引用(refs/remotes/<remote>/<默认分支>),不加它 git 会按
 * branch.autoSetupMerge 默认给新托管分支挂上对远端默认分支的 upstream 配置
 * (branch.<name>.remote/merge)——此后裸 git push/pull 可能误推/误并默认分支,
 * 破坏自动 worktree 的独立分支边界;起点是本地分支时 --no-track 为无害 no-op。
 */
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
  // 只补复制 baseRepo 里**未被 git 跟踪**的本地配置(settings.local.json 之类):
  // 被跟踪的受控内容已由 stageCheckout / 池 reset 按 worktree 的 sourceBranch
  // 检出——用 baseRepo 旧 checkout 覆盖会让自动 worktree 带着旧 Agent 配置启动,
  // 且这些文件与新 HEAD 不同时一创建就 dirty(后台完整 checkout 明确排除
  // .claude/.sivi,永远不会修复)。
  const tracked = await listProtectedClaudeSiviPaths(baseRepo, worktreePath);
  await copyDirIfExists(path.join(baseRepo, '.claude'), path.join(worktreePath, '.claude'), {
    excludeTopLevelDirs: CLAUDE_COPY_EXCLUDED_TOP_LEVEL_DIRS,
    overwriteExisting: options.overwriteExisting,
    skipRepoRelPaths: tracked,
    repoRoot: baseRepo,
  });
  await copyDirIfExists(path.join(baseRepo, '.sivi'), path.join(worktreePath, '.sivi'), {
    overwriteExisting: options.overwriteExisting,
    skipRepoRelPaths: tracked,
    repoRoot: baseRepo,
  });
}

/**
 * 主入口: 创建一个 worktree 并把元信息写入 store + DB。
 *
 * 串行步骤 (任一失败 → classifyError → 返回 ok:false; 已建半成品需回滚):
 *   1. detectCwd 校验(isGitRepo / gitInstalled / !isInsideWorktree)
 *   2. listBranches 校验 sourceBranch 存在
 *   3. 计算 path = baseRepo/.cindy-worktrees/<name>; 已存在 → 重新 avoidCollision 拿一个
 *   4. mkdirp parent
 *   5. git worktree add -b cindy/<name> <path> <sourceBranch>
 *      失败时若 stderr 含 core.longpaths → 自动 git config --global core.longpaths true 重试一次
 *   6. copyClaudeSiviDirs(跳过 .claude/worktrees 这类历史工作区状态)
 *   7. applyWorktreeIncludeFile
 *   8. worktreeStore.set(sessionId, meta) → 同步写 sessions.worktree_path
 *   (不再无条件写全局 safe.directory:dubious-ownership 时由 gitExec 幂等按需处理;
 *    删除/归档时由 removeWorktreeForSession 清理该 path 的条目, 见 #2627)
 */
interface ActiveBackgroundCheckout {
  controller: AbortController;
  path: string;
  /** Resolves when background checkout finishes cleanly; rejects on checkout error. */
  promise: Promise<void>;
  /** Fail-soft settled promise (for awaiting lease release / abort completion). */
  done: Promise<void>;
}

const activeBackgroundCheckouts = new Map<string, ActiveBackgroundCheckout>();

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

export async function awaitBackgroundCheckout(sessionId: string): Promise<void> {
  await activeBackgroundCheckouts.get(sessionId)?.done;
}

/**
 * Wait until a tracked background full checkout for `sessionId` finishes cleanly.
 * Unlike `awaitBackgroundCheckout` (fail-soft for rollback), this propagates any
 * checkout failure and falls back to persisted `meta.backgroundCheckoutPending`
 * across process restarts / FIFO eviction so callers never inspect or run tools
 * against a half-checked-out or broken tree.
 */
export async function ensureBackgroundCheckoutReady(
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const active = activeBackgroundCheckouts.get(sessionId);
  if (!active) {
    const priorFailure = getBackgroundCheckoutFailure(sessionId);
    if (priorFailure) throw priorFailure;
    if (store.get(sessionId)?.backgroundCheckoutPending) {
      throw new Error(
        `Worktree background checkout for session ${sessionId} did not complete; refusing to run against an incomplete tree`,
      );
    }
    return;
  }
  if (!signal) {
    await active.promise;
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      active.promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(createAbortError(signal.reason));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Test-only helper to simulate a process restart while keeping persisted worktreeStore entries intact. */
export function _resetInMemoryBackgroundCheckoutStateForTests(): void {
  activeBackgroundCheckouts.clear();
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
  /** Internal opt-in to refresh a selected full remote default ref. */
  refreshDefaultSource?: boolean;
  /** Keep a handle on the background checkout so deferred readiness checks and failure compensation can wait for it. */
  trackBackgroundCheckout?: boolean;
  /**
   * Propagate selective-checkout failures (e.g. missing rule files when a required smudge filter fails)
   * instead of falling back to background checkout that excludes `.claude`/`.sivi`.
   */
  strictSelectiveCheckout?: boolean;
  /**
   * Return only after the whole tree is checked out, and fail (with rollback) if that checkout fails.
   * For callers that hand the directory to a running agent, which must not see a half-written tree.
   */
  awaitFullCheckout?: boolean;
  /** Host profile/owner fence, checked again immediately before metadata publication. */
  assertWriteAllowed?: () => void;
  /** Defer the denormalized session row update until the caller commits the session. */
  deferDbSync?: boolean;
  /** Local task creation can become stale while queued or while Git is running. */
  assertCurrent?: () => void;
  /** External abort signal (e.g. task deleted/archived during async provisioning). */
  signal?: AbortSignal;
  /** Optional stage updates while waiting in queue vs executing Git creation. */
  onStageChange?: (stage: 'queued' | 'creating') => void;
  /** Optional progress updates emitted during large Multibox clones. */
  onProgress?: (progress: MultiboxProgressUpdate) => void;
}

export async function createWorktree(req: CreateWorktreeReq, options?: CreateWorktreeOptions): Promise<CreateWorktreeResp> {
  options?.assertWriteAllowed?.();
  // An account switch during queueing or Git work must not stamp this checkout as the new owner's.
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
    ...(normalizedRecoveryKey ? { recoveryKey: normalizedRecoveryKey } : {}),
  };
  activePrecreatedCreates.set(req.sessionId, activeEntry);
  const create = async (): Promise<CreateWorktreeResp> => {
    try {
      return await withRepoWorktreeQueue(
        req.baseRepo,
        (releaseRepoQueue) => {
          worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
          return createWorktreeInner(req, options, releaseRepoQueue, owner, activeEntry);
        },
        {
          signal: controller.signal,
          onQueueWaitStart: () => options?.onStageChange?.('queued'),
          onQueueAcquired: () => options?.onStageChange?.('creating'),
        },
      );
    } catch (err) {
      if (controller.signal.aborted) {
        return { ok: false, error: classifyError(classifyAny(err)) };
      }
      throw err;
    }
  };
  try {
    return await withPrecreatedWorktreeOperationQueue(req.sessionId, create);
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
  const snap: CreatedSnapshot = {};
  const totalStartedAt = Date.now();
  try {
    throwIfCreateAborted(signal);
    // 0. 防御性校验显式 worktree name(IPC 不可信, 调试 / 未来扩展 / 误用
    //    都可能传入非法值)。只有空白名是生成请求；包括 auto-* 在内的合法非空名
    //    都按显式名称保留。
    //    要求: [a-z0-9-], 首尾字母数字, 无连续 --, 长度 ≤20。
    //    符合 git ref + Windows/POSIX 路径 + cli flag 安全的交集。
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

    // 1. detect
    const cwdInfo = await timed('detect cwd', () => detectCwd(req.baseRepo));
    options?.assertCurrent?.();
    if (!cwdInfo.gitInstalled) {
      return {
        ok: false,
        error: classifyError({ cause: { code: 'ENOENT', syscall: 'spawn git' } }),
      };
    }
    if (!cwdInfo.isGitRepo) {
      return { ok: false, error: classifyError({ stderr: 'not a git repository' }) };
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

    let sourceBranch = req.sourceBranch;
    if (options?.refreshDefaultSource && sourceBranch?.startsWith('origin/')) {
      // The new-task picker sends short local names and full remote refs.
      const localRef = `refs/heads/${sourceBranch}`;
      if (await revParseCommit(baseRepo, localRef)) sourceBranch = localRef;
    }

    // 1b. Idempotent replay by (sessionId, recoveryKey): if a previous remote create
    // already committed its worktree and only the reply was lost on weak network,
    // return the exact existing metadata instead of spawning a duplicate worktree.
    if (recoveryKey) {
      const existing = store.get(req.sessionId);
      if (existing) {
        const sameOwner = existing.ownerStamp?.dataOwnerId === owner.dataOwnerId;
        const sameKey = sameOwner && existing.recoveryKey === recoveryKey;
        const sameRepo = sameKey && (await sameNormalizedPath(existing.baseRepo, baseRepo));
        const sameBranch = sameKey
          && (existing.sourceBranch === sourceBranch || existing.sourceBranch === req.sourceBranch);
        if (sameKey && sameRepo && sameBranch && !existing.quarantinePath && (await pathExists(existing.path))) {
          if (options?.awaitFullCheckout) {
            releaseRepoQueue();
            await ensureBackgroundCheckoutReady(req.sessionId, signal);
          }
          throwIfCreateAborted(signal);
          options?.assertWriteAllowed?.();
          worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
          options?.assertCurrent?.();
          const latest = store.get(req.sessionId);
          if (latest && latest.ownerStamp?.dataOwnerId === owner.dataOwnerId
            && latest.recoveryKey === recoveryKey && latest.path === existing.path
            && latest.baseRepo === existing.baseRepo && latest.sourceBranch === existing.sourceBranch
            && !latest.quarantinePath && (await pathExists(latest.path))) {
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

    // 2. branches — sourceBranch 既可以是本地分支(常规 schedule),也可以是
    //    任意 commit-ish。
    //    本地分支命中优先,否则用 rev-parse 校验是不是合法 commit-ish。
    const { branches } = await timed('list branches', () => listBranches(baseRepo));
    if (!branches.includes(sourceBranch)) {
      try {
        await gitExec(['rev-parse', '--verify', `${sourceBranch}^{commit}`], baseRepo);
      } catch {
        return {
          ok: false,
          error: {
            kind: 'unknown',
            message: `源分支 "${sourceBranch}" 不存在`,
            hint: '请刷新分支列表或选择其他源分支',
          },
        };
      }
    }

    if (options?.refreshDefaultSource) {
      await refreshSelectedDefaultSource(baseRepo, sourceBranch);
    }

    // 3. 路径冲突避让
    const taken = await timed('collect taken names', () => getTakenNames(baseRepo));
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
    // 显式 collision（含大小写与 ref 层级冲突）统一走 avoidCollision。
    let name = avoidCollision(requestedName, taken);
    let worktreePath = path.join(baseRepo, MANAGED_WORKTREE_DIR_NAME, name);
    // 文件系统 collision(store 没记录但目录已存在): 多走一次 avoid
    let attempts = 0;
    while ((await pathExists(worktreePath)) && attempts < 100) {
      const all = [...taken, name];
      name = avoidCollision(name, all);
      worktreePath = path.join(baseRepo, MANAGED_WORKTREE_DIR_NAME, name);
      attempts += 1;
    }
    if (activeEntry) activeEntry.worktreePath = worktreePath;

    let bgFinished = false;
    let publishedGeneration: string | null = null;
    const clearBackgroundCheckoutPending = async (generation: string): Promise<void> => {
      try {
        await withWorktreeResourceLock(worktreePath, async () => {
          const current = store.get(req.sessionId);
          if (!current || current.generation !== generation || !current.backgroundCheckoutPending) return;
          const next = { ...current };
          delete next.backgroundCheckoutPending;
          await store.set(req.sessionId, next, undefined, metadataOnlyWrite);
        });
      } catch (err) {
        log.warn(
          `[worktree] failed to clear backgroundCheckoutPending for ${worktreePath}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    };

    // 4. mkdirp parent
    const resp = await withWorktreeResourceLock(worktreePath, async (): Promise<CreateWorktreeResp> => {
      options?.assertCurrent?.();
      throwIfCreateAborted(signal);
      await ensureManagedWorktreeExcluded(baseRepo, worktreePath);
      const parentDir = path.dirname(worktreePath);
      await timed('ensure parent directory', () => fs.mkdir(parentDir, { recursive: true }));
      snap.parentEnsured = parentDir;

      // 5. git worktree add(--no-checkout 跳过文件解压, 加速主流程; longpaths 自动重试)
      //    对齐 CC Desktop: 大型仓库的全 checkout 可能耗时数十秒, 改成只建 worktree 元数据,
      //    后续 stageCheckout 同步拉关键文件, 全 checkout 后台跑。
      //    仓库使用 Multibox 时改走 git multibox add(见 ./multibox): 一次给出带引擎缓存的
      //    完整目录, 不带 --no-checkout(带上会退回普通 worktree), 失败原样返回不改用 git 重试。
      const branch = getBranchName(name);
      const useMultibox = await timed('detect multibox', () => shouldUseMultibox(baseRepo, { purpose: 'create' }));
      throwIfCreateAborted(signal);
      const createGitOpts = signal ? { signal } : undefined;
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
                      options.onProgress?.(update);
                    }
                  },
                }
              : {}),
          };
          const added = await timed('git multibox add', () =>
            withMultiboxHeavyOpQueue(
              () => gitExec(buildMultiboxAddArgs(branch, worktreePath, sourceBranch), baseRepo, multiboxGitOpts),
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
          maybeTriggerMultiboxAutoUpdate();
        } catch (err) {
          return { ok: false, error: classifyError(classifyAny(err)) };
        }
      } else {
        const addArgs = buildWorktreeAddArgs(branch, worktreePath, sourceBranch);
        try {
          await timed('git worktree add', () => gitExec(addArgs, baseRepo, createGitOpts));
        } catch (err) {
          if (err instanceof GitExecError && /filename too long|core\.longpaths/i.test(err.stderr)) {
            // 启用 core.longpaths 后重试一次
            try {
              await gitExec(['config', '--global', 'core.longpaths', 'true']);
              await timed('git worktree add retry', () => gitExec(addArgs, baseRepo, createGitOpts));
            } catch (retryErr) {
              return { ok: false, error: classifyError(classifyAny(retryErr)) };
            }
          } else {
            return { ok: false, error: classifyError(classifyAny(err)) };
          }
        }
      }
      snap.worktreeAdded = { path: worktreePath, baseRepo, multibox: useMultibox };
      snap.checkoutIncomplete = !useMultibox;
      throwIfCreateAborted(signal);

      // Built-in task startup still gets the staged fast path. Callers that need
      // the complete tree can check it out once, without the selective pass or
      // its exclusions. Multibox already returns a complete tree.
      //
      // Once the branch and worktree directory exist (and the checkout lease is
      // recorded for non-Multibox), release the repo-level create queue before
      // running per-worktree checkout / copy / include / metadata work. That way
      // a slow full checkout (e.g. huge repo or slow Git LFS download) never
      // head-of-line blocks other worktree creations on the same repository, while
      // `withWorktreeResourceLock(worktreePath)` keeps this checkout isolated.
      let bgPromise: Promise<void> | undefined;
      let bgDone: Promise<void> | undefined;
      let bgAbortController: AbortController | undefined;
      let onCreateAbort: (() => void) | undefined;
      if (useMultibox) {
        releaseRepoQueue();
      } else {
        const checkoutLease = await acquireWorktreeRuntimeLease(`checkout:${req.sessionId}`, worktreePath);
        if (!checkoutLease) throw new Error('managed checkout runtime lease is missing');
        releaseRepoQueue();
        let requireCompleteCheckout = true;
        try {
          // Git copies the sparse rules during worktree add, but --no-checkout leaves
          // the index empty. A pathspec checkout cannot honor missing skip-worktree bits.
          const sparse = await hasInheritedSparseCheckout(baseRepo, worktreePath, signal);
          requireCompleteCheckout = sparse || Boolean(options?.awaitFullCheckout);
          if (requireCompleteCheckout) {
            const gitOptions: GitExecOpts = {
              disableAutoMaintenance: true,
              extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
              signal,
              onSpawn: (pid) => recordWorktreeRuntimeLeaseChild(checkoutLease, pid),
            };
            await timed('full checkout', () => withCheckoutQueue(async () => {
              if (sparse) {
                const { stdout } = await gitExec(['rev-parse', '--verify', 'HEAD'], worktreePath, gitOptions);
                const head = stdout.trim();
                await gitExec(['read-tree', '-m', '-u', '--no-recurse-submodules', head], worktreePath, gitOptions);
                snap.checkoutIncomplete = false;
                // Path checkout invokes post-checkout with unchanged HEAD and flag 0.
                // read-tree does not. Let Git resolve configured hooks and propagate failures.
                await gitExec(['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, '0'], worktreePath, gitOptions);
              } else {
                await gitExec(['checkout', '--no-recurse-submodules', 'HEAD', '--', '.'], worktreePath, gitOptions);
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
              (err: unknown) => {
                recordBackgroundCheckoutFailure(req.sessionId, err);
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
            // A queued writer can run long after publication and overwrite an agent's edit.
            // Keep the abort handle registered while waiting for all tracked paths to land.
            if (requireCompleteCheckout) await bgPromise;
          }
        } catch (err) {
          if (err instanceof GitExecError && err.cleanupUnconfirmed) {
            snap.checkoutCleanupUnconfirmed = true;
            throw err;
          }
          if (requireCompleteCheckout || options?.strictSelectiveCheckout || signal?.aborted) throw err;
          // Preserve the staged path's existing fail-soft behavior.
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
      // 防止 unhandled rejection(stageCheckout 已设 .catch 但再保险一次)
      bgPromise?.catch(() => {});

      // Git already shares default hooks. Preserve core.hooksPath (including
      // inherited/relative settings); writing it here changes every checkout.

      // 6. copy .claude / .sivi(目录不存在则跳过)
      throwIfCreateAborted(signal);
      try {
        await timed('copy .claude/.sivi', () => copyClaudeSiviDirs(baseRepo, worktreePath));
      } catch (err) {
        // 拷贝失败不致命(.claude/.sivi 是辅助), 但仍记录并继续
        log.warn(
          `[worktree] copy .claude/.sivi failed for ${worktreePath}:`,
          err instanceof Error ? err.message : String(err),
        );
      }

      // 7. include patterns
      //    Multibox 已按 .worktreeinclude 克隆过同一批文件(同盘为 reflink); 只补缺,
      //    不用整份复制覆盖它们。
      throwIfCreateAborted(signal);
      try {
        const results = await timed('apply include file', () => (useMultibox
          ? applyWorktreeIncludeFile(baseRepo, worktreePath, { overwriteExisting: false })
          : applyWorktreeIncludeFile(baseRepo, worktreePath)),
        );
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

      // 8. Recheck after asynchronous Git/setup work before publishing metadata.
      // The profile/session lock also closes the check -> store.set window.
      try {
        throwIfCreateAborted(signal);
        options?.assertWriteAllowed?.();
        worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
        options?.assertCurrent?.();
      } catch (error) {
        // Rollback must not race our own background checkout writer.
        bgAbortController?.abort();
        await bgDone?.catch(() => undefined);
        throw error;
      }
      // store + DB
      const meta: WorktreeMeta = {
        sessionId: req.sessionId,
        name,
        path: worktreePath,
        baseRepo,
        branch,
        sourceBranch,
        createdAt: nowIso(),
        generation: randomUUID(),
        ...(recoveryKey ? { recoveryKey } : {}),
        ...(bgPromise && !bgFinished ? { backgroundCheckoutPending: true } : {}),
        ...(useMultibox ? { multibox: true } : {}),
        ...(multiboxEnv ? { multiboxEnv } : {}),
        ...(multiboxWarnings ? { multiboxWarnings } : {}),
        ephemeral: req.ephemeral ?? false,
      };
      await timed('persist metadata', () => store.set(req.sessionId, meta, async () => {
        // The registry lock wait is async too: recheck after acquiring it,
        // immediately before the synchronous read/modify/write.
        throwIfCreateAborted(signal);
        options?.assertWriteAllowed?.();
        worktreeManagerPorts().assertPrecreatedSessionNotCancelled(req.sessionId);
        options?.assertCurrent?.();
      }, { syncDb: !options?.deferDbSync, owner }));

      log.info(`[worktree:create] total completed in ${Date.now() - totalStartedAt}ms`);
      return { ok: true, meta };
    });
    if (resp.ok && resp.meta.generation) {
      publishedGeneration = resp.meta.generation;
      if (bgFinished && resp.meta.backgroundCheckoutPending) {
        await clearBackgroundCheckoutPending(publishedGeneration);
      }
    }
    return resp;
  } catch (err) {
    // Release the repo-level create queue before waiting on checkout or rollback.
    releaseRepoQueue();
    snap.backgroundCheckoutAbort?.abort();
    // Failed worker creation must also wait when metadata has not been published yet.
    if (options?.trackBackgroundCheckout) {
      await awaitBackgroundCheckout(req.sessionId);
    }
    // 兜底: 任何未捕获的异常走 classifier + rollback
    await rollbackPartialCreate(snap);
    if (!store.get(req.sessionId)) {
      clearBackgroundCheckoutFailure(req.sessionId);
    }
    log.warn(
      `[worktree:create] failed after ${Date.now() - totalStartedAt}ms:`,
      err instanceof Error ? err.message : String(err),
    );
    return { ok: false, error: classifyError(classifyAny(err)) };
  }
}

/**
 * Bounded wall-clock budget for archive/delete preflight (`getRemovalPreview`).
 * Measured on Windows NTFS against this monorepo: `git status --porcelain` takes
 * ~200–520ms while direct `.git` + `lstat` gitdir inspection takes ~0.5–1ms.
 * 2,000ms gives ~4x headroom on healthy repos while ensuring a slow/stalled Git
 * process is cancelled via `OperationBudget` (with bounded tree cleanup) and
 * immediately surfaces an honest confirmation prompt instead of hanging archive.
 */
export const REMOVAL_PREVIEW_BUDGET_MS = 2_000;

export interface RemovalPreviewOptions {
  /** Override the preflight time budget (tests only; never exposed over IPC). */
  budgetMs?: number;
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

/**
 * 删除/归档确认框的 worktree 预检(P1):区分真实文件改动、真实进行中 Git 操作/冲突、
 * 孤立 REBASE_HEAD 历史标记与有界预算内的超时/检查失败。ephemeral(scheduler 池)不算——
 * 它不走删除回收。超时/失败仍保留 `dirty: true` 供旧远端/手机端 fail-closed，但通过
 * `state` 告知新端真实原因且不开放 `canDiscardChanges`。
 */
export async function getRemovalPreview(
  sessionId: string,
  options?: RemovalPreviewOptions,
): Promise<WorktreeRemovalPreview> {
  return inspectRemovalPreview(store.get(sessionId), options);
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

      // Fast path (~0.5-1ms): read `<worktreePath>/.git` and inspect operation markers
      // directly before spawning `git status --porcelain`.
      const fastGitDir = options?.gitDir ?? await operationWait(resolveWorktreeGitDirFast(worktreePath));
      let gitOpState: GitOperationStateKind | null = null;
      if (fastGitDir) {
        gitOpState = await operationWait(inspectGitOperationStateInDir(fastGitDir));
        if (gitOpState === 'active') {
          return { hasWorktree: true, dirty: true, state: 'git-operation', ...discardFlag };
        }
      }

      const status = await inspectWorktreeStatus(worktreePath, { repairSafeDirectory: false }, options?.exec);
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

      // Working tree is clean: verify (or re-verify after `git status` to close concurrent
      // rebase/merge start races) that no active Git operation exists.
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

// ── removeWorktreeForSession (无 IPC, 仅会话显式删除/归档路径调) ─────────────

const removeWorktreeQueues = new Map<string, Promise<void>>();

export interface RemoveWorktreeOptions {
  /** destructive remove 前确认 owning session 仍处于允许回收的状态。 */
  canRemove?: () => Promise<boolean>;
  /** archived/deleted 引用只有在对应 runtime 已关闭时才可忽略。 */
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  /**
   * 预创建补偿回收不能把用户可能已经手动写入的内容变成无会话可恢复的快照；
   * 命中 dirty 时保留整个 worktree。
   */
  preserveDirty?: boolean;
  /**
   * Explicit cancellation of an unclaimed pre-created worktree may reclaim
   * dead-owner runtime leases for its exact path. Ordinary task removal keeps
   * those leases protective because they may belong to detached children.
   */
  reclaimOrphanedRuntimeLeases?: boolean;
}

/**
 * 显式归档／删除通过持久请求、全本地引用和运行态守卫回收。
 * 内容快照不改动原目录或暂存区；确认目录消失后才清登记，失败保留请求供重试。
 * 创建失败的补偿仍走保留脏内容的窄路径。调用方须处理锁／持久化不可用错误。
 */
export async function removeWorktreeForSession(
  sessionId: string,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  // Wait for any tracked background checkout of this session so removal/discard
  // does not race with our own `checkout:<sessionId>` runtime lease.
  // Do NOT clear `backgroundCheckoutFailures` here: removal may preserve the
  // directory (e.g. `.worktree-keep`, live session refs, dirty tree, or remove
  // error), in which case callers restoring the session must still see the failure.
  await awaitBackgroundCheckout(sessionId);
  if (!options.preserveDirty && !options.canRemove) {
    // Existing no-options callers are creation/import failure compensation.
    // They may discard an unclaimed clean checkout, but cannot authorize a
    // normal task's terminal transition merely by calling this API.
    options = { ...options, preserveDirty: true, canRemove: async () => {
      try {
        const db = getDbClient();
        return Boolean(db.readLocalWorktreeReferences)
          && !(await db.readLocalWorktreeReferences!()).some((row) => row.id === sessionId);
      } catch { return false; }
    } };
  }
  if (!options.preserveDirty) {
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
  let preserveReason: PrecreatedWorktreePreserveReason | null = null;
  const previous = removeWorktreeQueues.get(sessionId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const meta = store.get(sessionId);
      if (meta) {
        preserveReason = await withWorktreeResourceLock(meta.path, () =>
          removeWorktreeForSessionInner(sessionId, options),
        );
      }
    });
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

async function removeWorktreeForSessionInner(
  sessionId: string,
  options: RemoveWorktreeOptions,
): Promise<PrecreatedWorktreePreserveReason | null> {
  let meta = store.get(sessionId);
  if (!meta) return null;
  if (meta.pendingSessionTransfer) return 'pending-transfer';
  if (meta.quarantinePath && !isExpectedQuarantinePath(meta, meta.quarantinePath)) {
    log.warn(`[worktree] preserved worktree at ${meta.path}: invalid persisted quarantine path`);
    return 'invalid-quarantine';
  }
  const hadPersistedQuarantine = Boolean(meta.quarantinePath);
  // A crash can happen after the quarantine marker is persisted but before Git moves
  // the directory. Repair that preparatory state before attempting another removal.
  if (meta.quarantinePath) {
    const quarantineExists = await pathExists(meta.quarantinePath);
    const originalExists = await pathExists(meta.path);
    if (!quarantineExists && originalExists) {
      const repaired = clearQuarantinePath(meta);
      try {
        await store.set(sessionId, repaired, undefined, metadataOnlyWrite);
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

  // 哨兵守卫: 用户放了 .worktree-keep ⇒ 无条件保留(必须在 dirty/stash 之前——
  // 哨兵是 untracked 文件,走到 stash 会连哨兵一起收走再删目录)。
  const guardedPaths = [...new Set([meta.path, worktreePath])];
  if (guardedPaths.some((candidate) => hasKeepSentinel(candidate))) {
    log.info(`[worktree] preserved worktree at ${worktreePath}: has ${'.worktree-keep'} sentinel`);
    return 'keep-sentinel';
  }

  // live-ref 守卫: worktree 路径仍被其它会话的 workingDir / worktreePath 指向时不删。
  // 产品终态不代表 runtime 已关闭；显式回收路径用 Maker 的运行态观察器确认。
  const liveKeys = await loadLiveSessionPathKeys({
    contextPath: worktreePath,
    excludeSessionId: sessionId,
    isSessionRuntimeAlive: options.isSessionRuntimeAlive,
  });
  if (options.reclaimOrphanedRuntimeLeases) {
    const reclaimed = await reclaimOrphanedWorktreeRuntimeLeases(worktreePath);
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

  // Store 只持久化创建时的托管分支；若用户/Agent 后来切到其它分支或 detached
  // HEAD，当前恢复协议无法在目录删除后可靠重建那个基底。必须在任何 snapshot、
  // quarantine 或 remove 前 fail closed，保留完整 worktree。
  if (!isManagedWorktreeBranchForName(meta.branch, meta.name)) {
    log.warn(
      `[worktree] preserved worktree at ${worktreePath}: registered branch ${meta.branch} ` +
        `is not a managed branch for ${meta.name}`,
    );
    return 'branch-mismatch';
  }
  const attachedBranch = await readAttachedWorktreeBranch(worktreePath);
  if (!attachedBranch) {
    // 若预创建目录已从磁盘彻底消失（ENOENT），不能因读不到 HEAD 分支而永久保留脏元数据，
    // 否则远程控制端账本会被这条无效条目锁死 30 天。
    if (removalOptions.preserveDirty && (await isWorktreeDirectoryAbsentOnDisk(worktreePath, meta.path))) {
      if (!(await canRemoveWorktree(removalOptions, worktreePath, sessionId))) {
        return 'claimed';
      }
      await gitExec(['worktree', 'prune'], meta.baseRepo).catch(() => undefined);
      await removeWorktreeSafeDirectory(meta.baseRepo, meta.path, meta.quarantinePath);
      await store.del(sessionId);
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

  // Multibox 仓库在创建时会从 base 克隆引擎缓存（可能数万忽略文件，见 rollbackPartialCreate），
  // 跳过逐文件 ignored 比对，避免既误拦又在 60s 回收窗口内超时；git/multibox remove 仍不带 -f。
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
    // ignored-file 对比可能读盘；完成后再核对一次 ownership，避免检查期间晚到的
    // maker:create-session 已认领目录却仍继续删除。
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
          await store.set(sessionId, clearQuarantinePath(meta), undefined, metadataOnlyWrite);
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
        // Preserve the actual path if the move-back itself fails; losing the
        // store entry would make the quarantined user data unreachable.
        try {
          await store.set(sessionId, { ...meta, quarantinePath: currentQuarantinePath }, undefined, metadataOnlyWrite);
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
        // Persist the intended quarantine path before the rename. This closes both
        // crash windows: after the marker is written but before the move, startup
        // can clear the stale marker because the original path still exists; after
        // the move, startup can continue from the persisted quarantine path.
        await store.set(sessionId, { ...meta, quarantinePath: candidate }, undefined, metadataOnlyWrite);
        quarantinePath = candidate;
        removalPath = candidate;
        // Atomically move the registered worktree out of its user-visible path
        // before the final ignored-file scan. New writes through the old path
        // can no longer race the scan and the subsequent remove.
        await gitExec(['worktree', 'move', meta.path, candidate], meta.baseRepo);
      } catch (err) {
        log.warn(
          `[worktree] preserve worktree at ${meta.path}: quarantine move failed`,
          err instanceof Error ? err.message : String(err),
        );
        await restoreQuarantine();
        return 'quarantine-failed';
      }

      // The move updates Git's worktree metadata, so both the final ownership
      // check and ignored-file scan can use the quarantined path.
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
      if (useIncompleteCheckoutForce && (await isIncompleteCheckoutWorktreeDirty(removalPath))) {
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
      // Multibox remove keeps the same dirty check without -f and atomically detaches the
      // directory to .multibox-trash-* before exiting, so the lstat below still verifies
      // removal while letting the detached __purge worker drain files at low priority.
      // Incomplete staged checkouts (--no-checkout whose background checkout was aborted or failed)
      // leave missing-from-checkout (` D`) entries that Git refuses to remove without --force, even
      // after quarantine + temp-index verification proved zero user modifications or untracked files.
      const removeArgs = useMultibox
        ? buildMultiboxRemoveArgs(removalPath)
        : useIncompleteCheckoutForce
          ? ['worktree', 'remove', '--force', removalPath]
          : ['worktree', 'remove', removalPath];
      if (useMultibox) {
        await gitExec(removeArgs, meta.baseRepo, { extraEnv: buildMultiboxGitEnv() });
      } else {
        await gitExec(removeArgs, meta.baseRepo);
      }
    } catch (error) {
      // A precreated compensation may never bypass Git's final dirty check.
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
    await removeWorktreeSafeDirectory(meta.baseRepo, meta.path, meta.quarantinePath, removalPath);
    await store.del(sessionId);
    clearBackgroundCheckoutFailure(sessionId);
    return null;
  };

  let useIncompleteCheckoutForce = false;
  if (await isWorktreeDirty(worktreePath)) {
    if (!meta.backgroundCheckoutPending || (await isIncompleteCheckoutWorktreeDirty(worktreePath))) {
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

/** Caller holds the session-create lock. Seal before deleting so a late create
 * cannot resurrect the cancelled id. Keep the seal even if dirty files prevent
 * removal; the same explicit cancellation can safely be retried later. */
export async function cancelPrecreatedWorktree(
  sessionId: string,
  locator: { path?: string; recoveryKey?: string },
  options: Pick<RemoveWorktreeOptions, 'canRemove' | 'reclaimOrphanedRuntimeLeases'>,
): Promise<DiscardPrecreatedWorktreeResult> {
  const active = activePrecreatedCreates.get(sessionId);
  if (active && matchesActivePrecreatedCreate(active, locator)) {
    if (!options.canRemove || !(await options.canRemove())) {
      return { status: 'preserved', reason: 'claimed' };
    }
    if (
      activePrecreatedCreates.get(sessionId) === active
      && matchesActivePrecreatedCreate(active, locator)
    ) {
      worktreeManagerPorts().sealPrecreatedSessionCancellation(sessionId);
      active.controller.abort();
    }
  }
  return withPrecreatedWorktreeOperationQueue(
    sessionId,
    async () => {
      const meta = store.get(sessionId);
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
      worktreeManagerPorts().sealPrecreatedSessionCancellation(sessionId);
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
    },
  );
}
export function assertPrecreatedSessionNotCancelled(sessionId: string): void {
  worktreeManagerPorts().assertPrecreatedSessionNotCancelled(sessionId);
}

/**
 * 手机在 worktree:create 之前先持久化 sessionId + recoveryKey；若进程在 create
 * 回包前退出，恢复端拿不到 path。这里仅在随机关联键与被控端持久元数据精确匹配时
 * 解析真实路径，再复用同一套 path / dirty / ownership 删除守卫。
 */
export async function discardPrecreatedWorktreeByRecoveryKey(
  sessionId: string,
  recoveryKey: string,
  options: Pick<RemoveWorktreeOptions, 'canRemove' | 'reclaimOrphanedRuntimeLeases'> = {},
): Promise<DiscardPrecreatedWorktreeResult> {
  const active = activePrecreatedCreates.get(sessionId);
  if (active && matchesActivePrecreatedCreate(active, { recoveryKey })) {
    if (!options.canRemove || (await options.canRemove())) {
      if (
        activePrecreatedCreates.get(sessionId) === active
        && matchesActivePrecreatedCreate(active, { recoveryKey })
      ) {
        active.controller.abort();
      }
    }
  }
  return withPrecreatedWorktreeOperationQueue(
    sessionId,
    async () => {
      const meta = store.get(sessionId);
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
    },
  );
}

/**
 * 回收「先 worktree:create、后 maker:create-session」中第二步失败后被放弃的预创建目录。
 *
 * 这是通用删除流程之外的窄补偿口：
 * - expectedPath 必须与 store 中该 sessionId 的受管路径精确匹配，控制端不能指定任意目录；
 * - ephemeral / dirty / keep sentinel / include-file 变化 / live-ref 冲突一律保留；
 * - canRemove 由宿主反复核对「session 未落库且无 live handle」，挡住晚到的 create；
 * - 正常创建后尚无独有 commit 的 cindy/* 或历史 xdt/* 分支才随目录删除；
 *   存在独有 commit 时保留分支。
 */
export async function discardPrecreatedWorktree(
  sessionId: string,
  expectedPath: string,
  options: Pick<RemoveWorktreeOptions, 'canRemove' | 'reclaimOrphanedRuntimeLeases'> = {},
): Promise<DiscardPrecreatedWorktreeResult> {
  const meta = store.get(sessionId);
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
    if (!(await abortAndAwaitBackgroundCheckout(sessionId, meta.path, PRECREATED_CHECKOUT_WAIT_MS))) {
      return { status: 'preserved', reason: 'in-progress' };
    }
  }

  const preserveReason = await removePrecreatedWorktreeWithReason(sessionId, {
    ...options,
    preserveDirty: true,
  });
  if (store.get(sessionId)) {
    return {
      status: 'preserved',
      ...(preserveReason ? { reason: preserveReason } : {}),
    };
  }

  // 目录成功移除后再读分支，封住用户在 dirty check 与 worktree remove 之间刚完成
  // commit 的窗口。store 元数据损坏时也绝不删除非本记录自动推导出的分支。
  const isGeneratedBranch = isManagedWorktreeBranchForName(meta.branch, meta.name);
  let branchTipToDelete: string | null = null;
  if (isGeneratedBranch) {
    try {
      const branchRef = `refs/heads/${meta.branch}`;
      const { stdout: branchTip } = await gitExec(
        ['rev-parse', '--verify', `${branchRef}^{commit}`],
        meta.baseRepo,
      );
      const { stdout } = await gitExec(
        ['rev-list', '--count', `${meta.sourceBranch}..${meta.branch}`],
        meta.baseRepo,
      );
      if (stdout.trim() === '0' && branchTip.trim()) {
        branchTipToDelete = branchTip.trim();
      }
    } catch {
      branchTipToDelete = null;
    }
  }

  let branchDeleted = false;
  if (branchTipToDelete) {
    try {
      // expected-old-value 让 ref 删除原子化：rev-list 后若别的进程刚给分支写入 commit，
      // update-ref 会拒绝，而不是用 `branch -D` 抹掉新 tip。
      await gitExec(
        ['update-ref', '-d', `refs/heads/${meta.branch}`, branchTipToDelete],
        meta.baseRepo,
      );
      branchDeleted = true;
    } catch (err) {
      // 目录和 store 已回收；分支删除失败按保守方向留下可恢复引用，不反向报整笔失败。
      log.warn(
        `[worktree] discarded pre-created directory but preserved branch ${meta.branch}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return { status: 'discarded', branchDeleted };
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
