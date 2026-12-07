/**
 * worktree 恢复（P1，对齐 Codex Desktop 的 snapshot-restore 思路）：
 * 会话的 worktree 被回收后（删除/归档/历史误删），从保留的 `cindy/<name>`
 * 或历史 `xdt/<name>` 分支重建
 * worktree，并把回收时留下的内容快照（refs/xdt/snapshots/<sessionId>，见 dirty.ts）
 * apply 回去，一键恢复到回收前的状态。
 *
 * 数据来源：sessions.worktree_path（回收时刻意不清，见 worktreeStore.del 注释）。
 * 路径必须能解析为 `<baseRepo>/.cindy-worktrees/<name>` 或历史
 * `<baseRepo>/.xdt-worktrees/<name>` 托管形态，其它一律按 no-worktree
 * 处理——绝不对非托管路径做 git 写操作。
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { and, eq, isNull, ne } from 'drizzle-orm';

import {
  clearSnapshotRef,
  getRestorableAutoStashSha,
  getRestorableSnapshotSha,
  markSnapshotConsumed,
} from './dirty';
import { readAttachedWorktreeBranch } from './attachedBranch';
import { gitExec, GitExecError } from './gitExec';
import { ensureManagedWorktreeExcluded } from './managedWorktreeExclude';
import {
  buildMultiboxGitEnv,
  buildMultiboxRestoreArgs,
  deferCarriedMultiboxConfig,
  logMultiboxAddResult,
  parseMultiboxAddResult,
  shouldUseMultibox,
} from './multibox';
import { withMultiboxHeavyOpQueue } from './worktreeConcurrency';
import { applyWorktreeIncludeFile } from './includePatternsEngine';
import { pathKey } from './liveSessionRefs';
import {
  getWorktreeRestoreMutation,
  getWorktreeRestoreMutationVersion,
  withWorktreeRestoreMutation,
} from './restoreLock';
import { copyClaudeSiviDirs } from './WorktreeManager';
import { clearBackgroundCheckoutFailure } from './backgroundCheckoutFailure';
import { restoreRecordedWorktree } from './restoreRecovery';
import { refreshMergedTaskBranch } from './mergedBranchRefresh';
import { readRecycleRecord } from './recycleJournal';
import {
  findPendingSnapshot,
  getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  type ParsedManagedPath,
  type WorktreeRestorePlanReads,
  type WorktreeRestoreStatus,
} from './restorePlanCore';
import { withWorktreeResourceLock } from './resourceLock';
import * as store from './worktreeStore';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import {
  getManagedWorktreeBranchCandidates,
  isManagedWorktreeBranchForName,
} from '../../shared/managedWorktreeBranches';

import type { WorktreeMeta } from './types';

export type { WorktreeRestoreStatus } from './restorePlanCore';

const log = createLogger('worktreeRestore');
interface InFlightRestore {
  result: Promise<WorktreeRestoreResult>;
  version: number;
  allowFreshStart: boolean;
}

const restoreInFlight = new Map<string, InFlightRestore>();
const sendReadyWorktrees = new Map<string, number>();

interface RestoredWorktreeExtras {
  multibox?: boolean;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
}

const pendingRestoredExtras = new Map<string, RestoredWorktreeExtras>();

function pendingExtrasKey(sessionId: string, worktreePath: string): string {
  return `${sessionId}\0${pathKey(worktreePath)}`;
}

export interface WorktreeRestoreResult {
  ok: boolean;
  /** ok=true 时：脏内容快照是否成功 apply（无快照时为 true）。 */
  snapshotApplied?: boolean;
  /** ok=false 时的稳定原因；renderer 侧负责 i18n 映射。 */
  reason?: 'gone' | 'no-worktree' | 'git-error';
  /** 诊断细节，不直接展示为用户文案。 */
  detail?: string;
}

/** 内部结果：额外标出这次是否把缺失的目录重建了出来（不进 IPC 返回值）。 */
type RestoreAttempt = WorktreeRestoreResult & { rebuilt?: true };

interface SessionWorktreeBinding {
  workingDir: string | null;
  worktreePath: string | null;
}

/** Resolves the managed worktree root for either the root itself or one of its descendants. */
function findManagedWorktreeRoot(candidatePath: string): string | null {
  try {
    let current = path.resolve(candidatePath);
    for (;;) {
      if (parseManagedWorktreePath(current)) return current;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  } catch {
    return null;
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readSessionWorktreeBinding(
  sessionId: string,
): Promise<SessionWorktreeBinding | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return rows[0] ?? null;
}

async function readWorktreeOwnerSessionId(worktreePath: string): Promise<string | null> {
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return null;

  const registeredOwner = store.getAll().find((meta) => pathKey(meta.path) === worktreeKey);
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      worktreePath: sessions.worktreePath,
      status: sessions.status,
    })
    .from(sessions)
    .where(ne(sessions.status, 'deleted'));
  if (
    registeredOwner &&
    rows.some((row) => row.id === registeredOwner.sessionId && row.status !== 'deleted')
  ) {
    return registeredOwner.sessionId;
  }
  const matchingRows = rows.filter(
    (row) => row.status !== 'deleted' && pathKey(row.worktreePath) === worktreeKey,
  );
  return matchingRows.find((row) => row.status === 'active')?.id ?? matchingRows[0]?.id ?? null;
}

async function refExists(baseRepo: string, ref: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', ref], baseRepo);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * PR cleanup may have removed the local managed branch while leaving its origin tracking ref.
 * Recreate only that exact local branch from the already-fetched tracking ref; restore never
 * performs network I/O, changes the primary checkout, or guesses a different commit.
 */
async function ensureLocalBranchForRestore(baseRepo: string, branch: string): Promise<void> {
  if (await refExists(baseRepo, localBranchRef(branch))) return;
  const remoteRef = originBranchRef(branch);
  if (!(await refExists(baseRepo, remoteRef))) {
    throw new Error(`restorable branch not found: ${branch}`);
  }
  try {
    await gitExec(['branch', branch, remoteRef], baseRepo);
  } catch (err) {
    // Another Cindy instance or manual recovery may have created it after our first probe.
    if (await refExists(baseRepo, localBranchRef(branch))) return;
    throw err;
  }
}

async function addRestoredWorktree(
  baseRepo: string,
  worktreePath: string,
  branch: string,
  snapshot?: string,
): Promise<RestoredWorktreeExtras> {
  await ensureManagedWorktreeExcluded(baseRepo, worktreePath);
  // Multibox also carries a local untracked .multibox.toml. If the pending stash holds
  // that path, defer only the just-copied base-identical config until snapshot apply.
  // Errors stay visible, never retried as a plain `git worktree add`.
  if (await shouldUseMultibox(baseRepo, { purpose: 'restore' })) {
    const { stdout } = await withMultiboxHeavyOpQueue(
      () => gitExec(buildMultiboxRestoreArgs(worktreePath, branch), baseRepo, { extraEnv: buildMultiboxGitEnv() }),
      { baseRepo },
    );
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    if (snapshot) await deferCarriedMultiboxConfig(baseRepo, worktreePath, snapshot);
    const multiboxEnv = parsed && Object.keys(parsed.environment).length > 0 ? parsed.environment : undefined;
    const multiboxWarnings = parsed && parsed.warnings.length > 0 ? parsed.warnings : undefined;
    return {
      multibox: true,
      ...(multiboxEnv ? { multiboxEnv } : {}),
      ...(multiboxWarnings ? { multiboxWarnings } : {}),
    };
  }
  const addArgs = ['-c', 'core.longpaths=true', 'worktree', 'add', worktreePath, branch];
  try {
    await gitExec(addArgs, baseRepo);
  } catch (err) {
    if (!(err instanceof GitExecError) || !/filename too long|core\.longpaths/i.test(err.stderr)) {
      throw err;
    }
    await gitExec(['config', '--global', 'core.longpaths', 'true']);
    await gitExec(addArgs, baseRepo);
  }
  return {};
}

async function applyPendingSnapshot(
  baseRepo: string,
  worktreePath: string,
  sessionId: string,
  worktreeName: string,
): Promise<boolean> {
  const pending = await findPendingSnapshot(restorePlanReads, baseRepo, sessionId, worktreeName);
  if (!pending) return true;
  try {
    // stash-form commit 可直接 apply，不依赖 stash 栈。ref 在成功 apply 后清理：
    // 内容已回到 worktree，后续再次回收如果仍 dirty 会生成新的 snapshot。
    await gitExec(['stash', 'apply', pending.sha], worktreePath);
    if (pending.source === 'snapshot') {
      await clearSnapshotRef(baseRepo, sessionId);
    }
    await markSnapshotConsumed(baseRepo, sessionId, pending.sha);
    return true;
  } catch (err) {
    log.warn(
      `[restore] snapshot apply failed for ${worktreePath} (${pending.sha.slice(0, 12)}):`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

function restoredWorktreeMeta(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras?: RestoredWorktreeExtras,
): WorktreeMeta {
  return {
    sessionId,
    name: parsed.name,
    path: worktreePath,
    baseRepo: parsed.baseRepo,
    branch,
    // 原始 sourceBranch 在回收时随 store 条目丢失,恢复后以自身分支占位
    // (仅影响 UI 显示,不参与任何 git 操作)。
    sourceBranch: branch,
    createdAt: new Date().toISOString(),
    ...(extras?.multibox ? { multibox: true } : {}),
    ...(extras?.multiboxEnv ? { multiboxEnv: extras.multiboxEnv } : {}),
    ...(extras?.multiboxWarnings?.length ? { multiboxWarnings: extras.multiboxWarnings } : {}),
  };
}

async function finishRestoredWorktree(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras?: RestoredWorktreeExtras,
): Promise<void> {
  await copyClaudeSiviDirs(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] copy .claude/.sivi failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await applyWorktreeIncludeFile(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] apply worktree include files failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await store.set(sessionId, restoredWorktreeMeta(sessionId, parsed, worktreePath, branch, extras));
}

const restorePlanReads: WorktreeRestorePlanReads = {
  getRegisteredWorktree: id => store.get(id),
  readSessionBinding: readSessionWorktreeBinding,
  pathKey,
  pathExists,
  pathIsDirectory,
  readRecycleRecord: (value, id) => readRecycleRecord(value, id),
  refExists,
  getRestorableSnapshotSha: (...args) => getRestorableSnapshotSha(...args),
  getRestorableAutoStashSha: (...args) => getRestorableAutoStashSha(...args),
  readAttachedWorktreeBranch: value => readAttachedWorktreeBranch(value),
  warn: (...args) => log.warn(...args),
};

/**
 * 发送期自动重建失败过的会话（本进程内）。目录缺失本身不再提示用户——发消息会自动重建；
 * 只有自动重建真的失败了，恢复横幅才需要出现，给出原因和重试入口。成功恢复后清除。
 */
const autoRestoreFailedSessions = new Set<string>();

/**
 * 查询会话 worktree 的可恢复状态（restore 横幅数据源）。任何异常都归入 no-worktree/gone 保守分支。
 * `restorable` 总带 `autoRestoreFailed`：旧宿主没有这个字段，控制端据此沿用旧的「目录缺失就提示」。
 * Node Host 的同名通道（host-ipc-registry 锁定契约）不做发送期重建，也不返回该字段，同样按旧行为提示。
 */
export async function getWorktreeRestoreStatus(sessionId: string): Promise<WorktreeRestoreStatus> {
  const { status } = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  if (status.state !== 'restorable') return status;
  return { ...status, autoRestoreFailed: autoRestoreFailedSessions.has(sessionId) };
}

/**
 * 一键恢复：用 Store 保存的精确分支，或唯一命中的 cindy/* / xdt/* 分支重建，
 * 然后 apply 内容快照并重新登记 store。
 * 快照 apply 失败时保留目录与快照，但移除 store 登记，避免后续回收把新编辑
 * 覆盖到同一个 snapshot ref；重试成功后才恢复本地配置并重新登记。
 */
async function restoreWorktreeForSessionOnce(sessionId: string): Promise<RestoreAttempt> {
  const plan = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  const { status } = plan;
  if ('worktreePath' in status && !plan.recordUnreadable) {
    try {
      const restored = await restoreRecordedWorktree(sessionId, status.worktreePath);
      if (restored !== null) {
        return {
          ok: restored,
          snapshotApplied: restored,
          ...(restored ? (status.state === 'restorable' ? { rebuilt: true } : {}) : { reason: 'git-error' as const }),
        };
      }
    } catch (error) {
      return { ok: false, reason: 'git-error', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  if (status.state === 'present') {
    if (plan.recordUnreadable) return { ok: true, snapshotApplied: status.hasSnapshot === false };
    const parsed = plan.parsed ?? parseManagedWorktreePath(status.worktreePath);
    if (!parsed) return { ok: true, snapshotApplied: true };
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath);
    if (!status.hasSnapshot) {
      if (!store.get(sessionId) && plan.branch) {
        const extras = pendingRestoredExtras.get(extrasKey);
        await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
        pendingRestoredExtras.delete(extrasKey);
      }
      return { ok: true, snapshotApplied: true };
    }
    if (!plan.branch) {
      log.warn(
        `[restore] preserved pending snapshot for ${status.worktreePath}: ` +
          'cannot confirm the expected managed HEAD branch',
      );
      return { ok: true, snapshotApplied: false };
    }
    const snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
    );
    if (!snapshotApplied) {
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    if (!store.get(sessionId) && plan.branch) {
      const extras = pendingRestoredExtras.get(extrasKey);
      await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
      pendingRestoredExtras.delete(extrasKey);
    }
    return { ok: true, snapshotApplied };
  }
  if (status.state !== 'restorable') {
    return { ok: false, reason: status.state === 'gone' ? 'gone' : 'no-worktree' };
  }
  const parsed = plan.parsed!;
  const branch = plan.branch!;
  let snapshotApplied: boolean;

  try {
    // 目录被手动删过时 git 元数据可能残留，先 prune 对账再 add。
    await gitExec(['worktree', 'prune'], parsed.baseRepo).catch(() => undefined);
    await ensureLocalBranchForRestore(parsed.baseRepo, branch);
    const pending = await findPendingSnapshot(restorePlanReads, parsed.baseRepo, sessionId, parsed.name);
    const restoredExtras = await addRestoredWorktree(parsed.baseRepo, status.worktreePath, branch, pending?.sha);
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath);
    // 快照必须先于本地配置恢复：未跟踪文件可能同时命中 .claude/.sivi 或
    // .xdtworktreeinclude / .worktreeinclude，提前拷贝会让 git stash apply 因目标已存在而失败。
    snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
    );
    if (!snapshotApplied) {
      if (restoredExtras.multibox || restoredExtras.multiboxEnv || restoredExtras.multiboxWarnings?.length) {
        pendingRestoredExtras.set(extrasKey, restoredExtras);
      } else {
        pendingRestoredExtras.delete(extrasKey);
      }
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    await finishRestoredWorktree(sessionId, parsed, status.worktreePath, branch, restoredExtras);
    pendingRestoredExtras.delete(extrasKey);
    clearBackgroundCheckoutFailure(sessionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[restore] worktree add failed for ${status.worktreePath}:`, msg);
    return { ok: false, reason: 'git-error', detail: msg };
  }

  log.info(
    `[restore] worktree restored at ${status.worktreePath} (session ${sessionId}, snapshotApplied=${snapshotApplied})`,
  );
  return { ok: true, snapshotApplied, rebuilt: true };
}

/** 发送期自愈把已合并的任务分支移到最新默认分支后，待告知 Agent 的一次性说明（按 owner 会话）。 */
export interface WorktreeFreshStartNotice {
  worktreePath: string;
  branch: string;
  baseLabel: string;
  head: string;
  previousHead: string;
}

type FreshStartListener = (sessionId: string, workingDir: string, notice: WorktreeFreshStartNotice) => void;
let freshStartListener: FreshStartListener | null = null;

/** 宿主注册：把「从最新默认分支重新开始」的说明交给下一条消息。未注册时说明被丢弃。 */
export function setWorktreeFreshStartListener(listener: FreshStartListener | null): void {
  freshStartListener = listener;
}

/**
 * 只在刚重建出目录、且快照（如有）已完整放回之后调用；仍持有该会话的恢复互斥。
 * 判断不成立或出错时什么都不改，等同原来的「恢复原分支」。
 */
async function startFreshIfMerged(sessionId: string, canMoveBranch: () => boolean): Promise<void> {
  const meta = store.get(sessionId);
  if (!meta?.branch || !isManagedWorktreeBranchForName(meta.branch, meta.name)) return;
  const worktreeKey = pathKey(meta.path);
  if (!worktreeKey) return;
  let bindings: Array<{ id: string; workingDir: string }> = [];
  const result = await refreshMergedTaskBranch({
    baseRepo: meta.baseRepo,
    worktreePath: meta.path,
    branch: meta.branch,
    canMoveBranch,
    readWorkingDirectories: async () => {
      const rows = await getDbClient().drizzle
        .select({ id: sessions.id, workingDir: sessions.workingDir })
        .from(sessions)
        .where(and(ne(sessions.status, 'deleted'), isNull(sessions.remoteHostId)));
      bindings = rows.flatMap(({ id, workingDir }) =>
        workingDir && pathKey(findManagedWorktreeRoot(workingDir)) === worktreeKey ? [{ id, workingDir }] : []);
      return bindings.some(({ id }) => id === sessionId) ? bindings.map(({ workingDir }) => workingDir) : null;
    },
  });
  if (!result.refreshed) {
    log.info(`[restore] kept restored branch for session ${sessionId}: ${result.reason}`);
    return;
  }
  const current = store.get(sessionId);
  if (current && pathKey(current.path) === pathKey(meta.path)) {
    // 只影响界面上的「来源分支」显示，不参与任何 git 操作。
    await store.set(sessionId, { ...current, sourceBranch: result.baseRef }, undefined, { syncDb: false })
      .catch((error) => log.warn('[restore] source branch update failed:', error instanceof Error ? error.message : String(error)));
  }
  const notice = {
    worktreePath: meta.path,
    branch: meta.branch,
    baseLabel: result.baseLabel,
    head: result.head,
    previousHead: result.previousHead,
  };
  for (const { id, workingDir } of bindings) freshStartListener?.(id, workingDir, notice);
}

/**
 * 同一 session 的 UI 恢复与发送期自愈共享一次 git mutation，避免并发 worktree add。
 * `startFreshWhenMerged` 只由发送期自愈传入：目录是这次重建出来的、旧工作已全部进入最新
 * 默认分支且没有未提交改动时，才允许移动分支。移动开始前加入的手动恢复会禁止移动，
 * 但仍共享同一次目录重建和快照恢复。
 */
export function restoreWorktreeForSession(
  sessionId: string,
  options?: { startFreshWhenMerged?: boolean },
): Promise<WorktreeRestoreResult> {
  const existing = restoreInFlight.get(sessionId);
  if (existing) {
    if (!options?.startFreshWhenMerged) existing.allowFreshStart = false;
    return existing.result;
  }
  const tracked = withWorktreeRestoreMutation(sessionId, async () => {
    const worktreePath = store.get(sessionId)?.path ?? (await readSessionWorktreeBinding(sessionId))?.worktreePath;
    const { rebuilt, ...result } = await (worktreePath
      ? withWorktreeResourceLock(worktreePath, () => restoreWorktreeForSessionOnce(sessionId))
      : restoreWorktreeForSessionOnce(sessionId));
    if (result.ok) autoRestoreFailedSessions.delete(sessionId);
    if (attempt.allowFreshStart && result.ok && rebuilt && result.snapshotApplied !== false) {
      await startFreshIfMerged(sessionId, () => attempt.allowFreshStart).catch((error) => {
        log.warn('[restore] fresh start check failed:', error instanceof Error ? error.message : String(error));
      });
    }
    return result;
  },
  ).finally(() => {
    if (restoreInFlight.get(sessionId) === attempt) {
      restoreInFlight.delete(sessionId);
    }
  });
  const attempt: InFlightRestore = {
    result: tracked,
    version: getWorktreeRestoreMutationVersion(sessionId),
    allowFreshStart: options?.startFreshWhenMerged === true,
  };
  restoreInFlight.set(sessionId, attempt);
  return tracked;
}

async function markSendReadyIfMutationStable(
  ownerSessionId: string,
  worktreePath: string,
  readinessKey: string,
  restoreVersion: number,
): Promise<boolean | null> {
  const ready = await pathIsDirectory(worktreePath);
  if (getWorktreeRestoreMutationVersion(ownerSessionId) !== restoreVersion) {
    const laterMutation = getWorktreeRestoreMutation(ownerSessionId);
    if (laterMutation) await laterMutation;
    return null;
  }
  if (ready) sendReadyWorktrees.set(readinessKey, restoreVersion);
  return ready;
}

export type ManagedWorktreeReadiness = 'ready' | 'gone' | 'retry';

// Legacy restore status folds probe errors into `gone`. Require successful probes
// before letting a send permanently select a conversation fallback.
async function confirmedMissingWorktree(worktreePath: string): Promise<boolean> {
  try {
    await fs.stat(worktreePath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  const parsed = parseManagedWorktreePath(worktreePath);
  if (!parsed) return false;
  try {
    const { stdout } = await gitExec(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], parsed.baseRepo);
    const refs = new Set(stdout.trim().split(/\r?\n/));
    return getManagedWorktreeBranchCandidates(parsed.name).every((branch) =>
      !refs.has(localBranchRef(branch)) && !refs.has(originBranchRef(branch)));
  } catch {
    return false;
  }
}

function noteAutoRestoreOutcome(ownerSessionId: string, result: WorktreeRestoreResult): void {
  if (result.ok) autoRestoreFailedSessions.delete(ownerSessionId);
  else if (result.reason === 'git-error') autoRestoreFailedSessions.add(ownerSessionId);
}

async function ensureOwnedWorktreeReady(
  ownerSessionId: string,
  worktreePath: string,
): Promise<ManagedWorktreeReadiness> {
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return 'retry';
  const readinessKey = `${ownerSessionId}\0${worktreeKey}`;

  // `git worktree add` creates the directory before a pending snapshot is applied. A second
  // send in that window must join the same restore instead of treating the directory as ready.
  const restoring = restoreInFlight.get(ownerSessionId);
  if (restoring) {
    const restoreVersion = restoring.version;
    const result = await restoring.result;
    noteAutoRestoreOutcome(ownerSessionId, result);
    if (!result.ok || result.snapshotApplied === false) return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath) ? 'gone' : 'retry';
    const ready = await markSendReadyIfMutationStable(
      ownerSessionId,
      worktreePath,
      readinessKey,
      restoreVersion,
    );
    return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
  }

  // Recycle cancellation/removal also owns this lock while the snapshot is detached from the
  // clean worktree. Wait for it, then re-check the store/snapshot state below.
  const mutating = getWorktreeRestoreMutation(ownerSessionId);
  if (mutating) await mutating;

  const currentMutationVersion = getWorktreeRestoreMutationVersion(ownerSessionId);

  // The first send in this process reconciles legacy states where a pending snapshot and store
  // registration both survived an interrupted cleanup. WorktreeManager now unregisters as soon
  // as it snapshots, so later sends use this zero-Git fast path until a later restore mutation
  // invalidates the versioned readiness entry.
  if (
    (await pathIsDirectory(worktreePath)) &&
    store.get(ownerSessionId) &&
    sendReadyWorktrees.get(readinessKey) === currentMutationVersion &&
    getWorktreeRestoreMutationVersion(ownerSessionId) === currentMutationVersion
  ) {
    return 'ready';
  }

  const restore = restoreWorktreeForSession(ownerSessionId, { startFreshWhenMerged: true });
  const restoreVersion =
    restoreInFlight.get(ownerSessionId)?.version ??
    getWorktreeRestoreMutationVersion(ownerSessionId);
  const result = await restore;
  noteAutoRestoreOutcome(ownerSessionId, result);
  if (!result.ok || result.snapshotApplied === false) return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath) ? 'gone' : 'retry';
  const ready = await markSendReadyIfMutationStable(
    ownerSessionId,
    worktreePath,
    readinessKey,
    restoreVersion,
  );
  return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
}

/**
 * 发送期自愈入口。DB working_dir 必须与 caller cwd 精确相同；cwd 可以是托管
 * worktree 根目录或其子目录。恢复与 snapshot readiness 始终按 owning session 的
 * worktree 根目录串行；其它 session 借用该目录时也必须等待 owner 的 pending
 * snapshot。快照 apply 冲突时返回 retry，绝不带着缺失的 WIP 静默继续。
 */
export async function getManagedWorktreeReadinessForSession(
  sessionId: string,
  expectedWorkingDir: string,
): Promise<ManagedWorktreeReadiness> {
  const expectedKey = pathKey(expectedWorkingDir);
  if (!expectedKey) return 'retry';

  let binding: SessionWorktreeBinding | null;
  try {
    binding = await readSessionWorktreeBinding(sessionId);
  } catch {
    return 'retry';
  }
  if (pathKey(binding?.workingDir) !== expectedKey) return 'retry';

  const worktreePath = findManagedWorktreeRoot(expectedWorkingDir);
  if (!worktreePath) return 'retry';
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return 'retry';

  let ownerSessionId: string | null;
  if (pathKey(binding?.worktreePath) === worktreeKey) {
    ownerSessionId = sessionId;
  } else {
    try {
      ownerSessionId = await readWorktreeOwnerSessionId(worktreePath);
    } catch {
      return 'retry';
    }
  }

  // An unowned managed directory remains usable as an ordinary cwd, but cannot be recreated.
  if (!ownerSessionId) return await pathIsDirectory(expectedWorkingDir) ? 'ready' : 'retry';

  const ready = await ensureOwnedWorktreeReady(ownerSessionId, worktreePath);
  if (ready !== 'ready' || !(await pathIsDirectory(expectedWorkingDir))) return ready === 'ready' ? 'retry' : ready;
  return 'ready';
}

/** Compatibility wrapper for callers that only need readiness. */
export async function restoreMissingManagedWorktreeForSession(sessionId: string, expectedWorkingDir: string): Promise<boolean> {
  return await getManagedWorktreeReadinessForSession(sessionId, expectedWorkingDir) === 'ready';
}
