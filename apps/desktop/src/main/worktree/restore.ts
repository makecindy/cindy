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
import { eq, ne } from 'drizzle-orm';

import { getRestorableAutoStashSha, getRestorableSnapshotSha } from './dirty';
import { readAttachedWorktreeBranch } from './attachedBranch';
import { gitExec } from './gitExec';
import { pathKey } from './liveSessionRefs';
import {
  getWorktreeRestoreMutation,
  getWorktreeRestoreMutationVersion,
  withWorktreeRestoreMutation,
} from './restoreLock';
import { restoreRecordedWorktree } from './restoreRecovery';
import { readRecycleRecord } from './recycleJournal';
import {
  getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  type WorktreeRestorePlanReads,
  type WorktreeRestoreStatus,
} from './restorePlanCore';
import { withWorktreeResourceLock } from './resourceLock';
import * as store from './worktreeStore';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import { getManagedWorktreeBranchCandidates } from '../../shared/managedWorktreeBranches';


import { refExists, restoreWorktreeFromPlan, type WorktreeRestoreResult } from './restoreMutation';
export type { WorktreeRestoreResult } from './restoreMutation';
export type { WorktreeRestoreStatus } from './restorePlanCore';

const log = createLogger('worktreeRestore');
const restoreInFlight = new Map<string, Promise<WorktreeRestoreResult>>();
const restoreInFlightVersions = new Map<string, number>();
const sendReadyWorktrees = new Map<string, number>();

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

/** 查询会话 worktree 的可恢复状态（restore 横幅数据源）。任何异常都归入 no-worktree/gone 保守分支。 */
export async function getWorktreeRestoreStatus(sessionId: string): Promise<WorktreeRestoreStatus> {
  return (await getWorktreeRestorePlan(sessionId, restorePlanReads)).status;
}

/** 同一 session 的 UI 恢复与发送期自愈共享一次 git mutation，避免并发 worktree add。 */
export function restoreWorktreeForSession(sessionId: string): Promise<WorktreeRestoreResult> {
  const existing = restoreInFlight.get(sessionId);
  if (existing) return existing;
  const restoreOnce = async () => restoreWorktreeFromPlan(
    sessionId, await getWorktreeRestorePlan(sessionId, restorePlanReads), restoreRecordedWorktree,
  );
  const tracked = withWorktreeRestoreMutation(sessionId, async () => {
    const worktreePath = store.get(sessionId)?.path ?? (await readSessionWorktreeBinding(sessionId))?.worktreePath;
    return worktreePath
      ? withWorktreeResourceLock(worktreePath, restoreOnce)
      : restoreOnce();
  },
  ).finally(() => {
    if (restoreInFlight.get(sessionId) === tracked) {
      restoreInFlight.delete(sessionId);
      restoreInFlightVersions.delete(sessionId);
    }
  });
  restoreInFlight.set(sessionId, tracked);
  restoreInFlightVersions.set(sessionId, getWorktreeRestoreMutationVersion(sessionId));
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
    const restoreVersion =
      restoreInFlightVersions.get(ownerSessionId) ??
      getWorktreeRestoreMutationVersion(ownerSessionId);
    const result = await restoring;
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

  const restore = restoreWorktreeForSession(ownerSessionId);
  const restoreVersion =
    restoreInFlightVersions.get(ownerSessionId) ??
    getWorktreeRestoreMutationVersion(ownerSessionId);
  const result = await restore;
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
  return ready === 'ready' ? (await pathIsDirectory(expectedWorkingDir) ? 'ready' : 'retry') : ready;
}

/** Compatibility wrapper for callers that only need readiness. */
export async function restoreMissingManagedWorktreeForSession(sessionId: string, expectedWorkingDir: string): Promise<boolean> {
  return await getManagedWorktreeReadinessForSession(sessionId, expectedWorkingDir) === 'ready';
}
