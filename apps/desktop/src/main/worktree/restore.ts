import path from 'node:path';
import fs from 'node:fs/promises';
import { and, eq, isNull, ne } from 'drizzle-orm';

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { getRestorableAutoStashSha, getRestorableSnapshotSha } from './dirty';
import { readAttachedWorktreeBranch } from './attachedBranch';
import { gitExec, withWorktreeGitAdmission } from './gitExec';
import { pathKey } from './liveSessionRefs';
import {
  getWorktreeRestoreMutation,
  getWorktreeRestoreMutationVersion,
  withWorktreeRestoreMutation,
} from './restoreLock';
import { refreshMergedTaskBranch } from './mergedBranchRefresh';
import { restoreRecordedWorktreeOutcome } from './restoreRecovery';
import { InvalidRecycleRecordError, readRecycleRecord, recycleJournalRoot, type WorktreeRecycleRecord } from './recycleJournal';
import { hasRecordedRecovery, isPendingExplicitHibernationRecord } from './recycleRecordCore';
import {
  findPendingSnapshot,
  getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  resolveUnownedManagedWorktreeReadiness,
  type ManagedWorktreeReadiness,
  type UnownedWorktreeStatState,
  type WorktreeRestoreFailureReason,
  type WorktreeRestorePlanReads,
  type WorktreeRestoreStatus,
} from './restorePlanCore';
import { withWorktreeResourceLock } from './resourceLock';
import * as store from './worktreeStore';
import { getActiveDataOwnerPushStamp } from '../appSessionState';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index';
import { getManagedWorktreeBranchCandidates, isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';


import { refExists, restoreWorktreeFromPlan, type WorktreeRestoreResult } from './restoreMutation';
export type { WorktreeRestoreResult } from './restoreMutation';
export type { WorktreeRestoreStatus } from './restorePlanCore';

const log = createLogger('worktreeRestore');
interface InFlightRestore {
  result: Promise<WorktreeRestoreResult>;
  version: number;
  allowFreshStart: boolean;
}

const restoreInFlight = new Map<string, InFlightRestore>();
const sendReadyWorktrees = new Map<string, number>();

type RestoreAttempt = WorktreeRestoreResult & { rebuilt?: true };

interface SessionWorktreeBinding {
  workingDir: string | null;
  worktreePath: string | null;
}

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

const autoRestoreFailures = new Map<string, WorktreeRestoreFailureReason>();

export async function getWorktreeRestoreStatus(sessionId: string): Promise<WorktreeRestoreStatus> {
  const { status } = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  if (status.state !== 'restorable') return status;
  const reason = autoRestoreFailures.get(sessionId);
  return { ...status, autoRestoreFailed: !!reason, ...(reason && { autoRestoreFailureReason: reason }) };
}

interface TaskRestore {
  owner: DataOwnerPushStamp;
  assertCurrent: () => void;
  path: string;
}

async function ownsTaskPath(sessionId: string, task: TaskRestore): Promise<boolean> {
  const key = pathKey(task.path);
  if (!key || !task.owner.dataOwnerId) return false;
  const record = await readRecycleRecord(task.path);
  task.assertCurrent();
  if (store.getAll().some(meta => meta.sessionId !== sessionId && pathKey(meta.path) === key)) return false;
  if (record) {
    return record.meta.sessionId === sessionId && pathKey(record.meta.path) === key
      && (!record.meta.ownerStamp || record.meta.ownerStamp.dataOwnerId === task.owner.dataOwnerId);
  }
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id, worktreePath: sessions.worktreePath })
    .from(sessions)
    .where(and(ne(sessions.status, 'deleted'), isNull(sessions.remoteHostId)));
  const matches = rows.filter(row => pathKey(row.worktreePath) === key);
  return matches.length === 1 && matches[0].id === sessionId;
}

async function restoreWorktreeForSessionOnce(sessionId: string, task?: TaskRestore): Promise<RestoreAttempt> {
  if (task && !(await ownsTaskPath(sessionId, task))) return { ok: false, reason: 'state-changed' };
  task?.assertCurrent();
  const plan = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  if (!task) return restoreWorktreeFromPlan(sessionId, plan, restoreRecordedWorktreeOutcome);
  task.assertCurrent();
  if (!('worktreePath' in plan.status) || pathKey(plan.status.worktreePath) !== pathKey(task.path)
    || plan.recordUnreadable) {
    return { ok: false, reason: 'state-changed' };
  }
  const attempt: { owner: DataOwnerPushStamp; rollback?: () => Promise<void> } = { owner: task.owner };
  try {
    return await withWorktreeGitAdmission(task.assertCurrent, () => restoreWorktreeFromPlan(
      sessionId, plan, (id, checkout) => restoreRecordedWorktreeOutcome(id, checkout, task),
      task.owner.dataOwnerId!, task.assertCurrent, attempt,
    ));
  } catch (error) {
    await attempt.rollback?.().catch(() => undefined);
    throw error;
  }
}

export interface WorktreeFreshStartNotice {
  worktreePath: string;
  branch: string;
  baseLabel: string;
  head: string;
  previousHead: string;
}

type FreshStartListener = (sessionId: string, workingDir: string, notice: WorktreeFreshStartNotice) => void;
let freshStartListener: FreshStartListener | null = null;

export function setWorktreeFreshStartListener(listener: FreshStartListener | null): void {
  freshStartListener = listener;
}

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

export function restoreWorktreeForSession(
  sessionId: string,
  options?: { startFreshWhenMerged?: boolean; task?: TaskRestore },
): Promise<WorktreeRestoreResult> {
  const task = options?.task;
  const existing = restoreInFlight.get(sessionId);
  if (existing) {
    if (task) return Promise.resolve({ ok: false, reason: 'state-changed' });
    if (!options?.startFreshWhenMerged) existing.allowFreshStart = false;
    return existing.result;
  }
  const tracked = withWorktreeRestoreMutation(sessionId, async () => {
    task?.assertCurrent();
    const worktreePath = task?.path ?? store.get(sessionId)?.path ?? (await readSessionWorktreeBinding(sessionId))?.worktreePath;
    let preserveBranch = false;
    const runRestoreOnce = async (): Promise<RestoreAttempt> => {
      if (task && !parseManagedWorktreePath(task.path)) return { ok: false, reason: 'no-worktree' };
      if (worktreePath && !task) {
        const pendingRecord = await readRecycleRecord(worktreePath, sessionId).catch(() => null);
        if (pendingRecord?.losslessVerify?.preserveBranch === true) {
          preserveBranch = true;
        }
      }
      return restoreWorktreeForSessionOnce(sessionId, task);
    };
    const { rebuilt, ...result } = await (worktreePath
      ? withWorktreeResourceLock(worktreePath, runRestoreOnce, undefined, task?.assertCurrent)
      : runRestoreOnce());
    if (result.ok) autoRestoreFailures.delete(sessionId);
    if (!preserveBranch && attempt.allowFreshStart && result.ok && rebuilt && result.snapshotApplied !== false) {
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

async function boundedPathIsDirectory(
  dir: string,
  key: string,
): Promise<'directory' | 'missing' | 'timeout'> {
  try {
    return (await runBoundedWorkdirOperation(dir, key, 5000, () => pathIsDirectory(dir)))
      ? 'directory'
      : 'missing';
  } catch {
    return 'timeout';
  }
}

function worktreeSendProbeScope(sessionId: string, worktreeKey: string): string {
  const owner = getActiveDataOwnerPushStamp();
  return `${owner.dataOwnerId ?? 'none'}:${owner.ownerGeneration ?? 0}:${sessionId}:${worktreeKey}`;
}

async function markSendReadyIfMutationStable(
  ownerSessionId: string,
  worktreePath: string,
  readinessKey: string,
  restoreVersion: number,
  probeScope: string,
): Promise<boolean | null> {
  const probe = await boundedPathIsDirectory(
    worktreePath,
    `worktree-send-restored-stat:${probeScope}`,
  );
  if (probe === 'timeout') return false;
  const ready = probe === 'directory';
  if (getWorktreeRestoreMutationVersion(ownerSessionId) !== restoreVersion) {
    const laterMutation = getWorktreeRestoreMutation(ownerSessionId);
    if (laterMutation) await laterMutation;
    return null;
  }
  if (ready) sendReadyWorktrees.set(readinessKey, restoreVersion);
  return ready;
}

export type { ManagedWorktreeReadiness } from './restorePlanCore';

async function boundedUnownedWorktreeStatState(
  targetPath: string,
  key: string,
): Promise<UnownedWorktreeStatState> {
  try {
    return await runBoundedWorkdirOperation(targetPath, key, 5000, async () => {
      try {
        return (await fs.stat(targetPath)).isDirectory() ? 'directory' : 'other';
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'enoent' : 'other';
      }
    });
  } catch {
    return 'other';
  }
}

async function confirmedMissingWorktree(worktreePath: string, probeScope: string): Promise<boolean> {
  try {
    const statResult = await runBoundedWorkdirOperation(
      worktreePath,
      `worktree-send-missing-stat:${probeScope}`,
      5000,
      async () => {
        try {
          await fs.stat(worktreePath);
          return 'exists' as const;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ('enoent' as const) : ('error' as const);
        }
      },
    );
    if (statResult !== 'enoent') return false;
  } catch {
    return false;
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

export async function hasNothingToRestore(sessionId: string): Promise<boolean> {
  const worktreePath = (await readSessionWorktreeBinding(sessionId))?.worktreePath;
  if (!worktreePath) return false;
  if (!parseManagedWorktreePath(worktreePath)) return true;
  const { status, parsed, recordUnreadable } = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  if (status.state !== 'gone' || recordUnreadable || !parsed) return false;
  if (hasRecordedRecovery(await readRecycleRecord(worktreePath, sessionId))) return false;
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey || !(await confirmedMissingWorktree(worktreePath, worktreeSendProbeScope(sessionId, worktreeKey)))) return false;
  return (await findPendingSnapshot(restorePlanReads, parsed.baseRepo, sessionId, parsed.name, { strict: true })) === null;
}

function noteAutoRestoreOutcome(ownerSessionId: string, result: WorktreeRestoreResult): void {
  if (result.ok) autoRestoreFailures.delete(ownerSessionId);
  else if (result.reason && result.reason !== 'gone' && result.reason !== 'no-worktree') {
    autoRestoreFailures.set(ownerSessionId, result.reason);
  }
}

async function ensureOwnedWorktreeReady(
  ownerSessionId: string,
  worktreePath: string,
): Promise<ManagedWorktreeReadiness> {
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return 'retry';
  const readinessKey = `${ownerSessionId}\0${worktreeKey}`;
  const probeScope = worktreeSendProbeScope(ownerSessionId, worktreeKey);

  const restoring = restoreInFlight.get(ownerSessionId);
  if (restoring) {
    const restoreVersion = restoring.version;
    const result = await restoring.result;
    noteAutoRestoreOutcome(ownerSessionId, result);
    if (!result.ok || result.snapshotApplied === false) {
      return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath, probeScope) ? 'gone' : 'retry';
    }
    const ready = await markSendReadyIfMutationStable(
      ownerSessionId,
      worktreePath,
      readinessKey,
      restoreVersion,
      probeScope,
    );
    return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
  }

  const mutating = getWorktreeRestoreMutation(ownerSessionId);
  if (mutating) await mutating;

  const currentMutationVersion = getWorktreeRestoreMutationVersion(ownerSessionId);

  if (
    store.get(ownerSessionId) &&
    sendReadyWorktrees.get(readinessKey) === currentMutationVersion
  ) {
    const existing = await boundedPathIsDirectory(
      worktreePath,
      `worktree-send-ready-stat:${probeScope}`,
    );
    if (existing === 'timeout') return 'retry';
    if (
      existing === 'directory' &&
      getWorktreeRestoreMutationVersion(ownerSessionId) === currentMutationVersion
    ) {
      return 'ready';
    }
  }

  const restore = restoreWorktreeForSession(ownerSessionId, { startFreshWhenMerged: true });
  const restoreVersion =
    restoreInFlight.get(ownerSessionId)?.version ??
    getWorktreeRestoreMutationVersion(ownerSessionId);
  const result = await restore;
  noteAutoRestoreOutcome(ownerSessionId, result);
  if (!result.ok || result.snapshotApplied === false) {
    return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath, probeScope) ? 'gone' : 'retry';
  }
  const ready = await markSendReadyIfMutationStable(
    ownerSessionId,
    worktreePath,
    readinessKey,
    restoreVersion,
    probeScope,
  );
  return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
}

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

  if (!ownerSessionId) {
    const probeScope = worktreeSendProbeScope(sessionId, worktreeKey);
    return resolveUnownedManagedWorktreeReadiness(worktreePath, expectedWorkingDir, {
      statPath: (targetPath) =>
        boundedUnownedWorktreeStatState(
          targetPath,
          `worktree-send-unowned-stat:${probeScope}:${pathKey(targetPath) ?? targetPath}`,
        ),
      isRecycleTransitioning: async () => {
        const current = await runBoundedWorkdirOperation(
          worktreePath,
          `worktree-send-unowned-journal:${pathKey(recycleJournalRoot())}:${probeScope}`,
          5000,
          () => readRecycleRecord(worktreePath),
        );
        return current?.phase === 'removing' || current?.phase === 'restoring';
      },
    });
  }

  const ready = await ensureOwnedWorktreeReady(ownerSessionId, worktreePath);
  if (ready !== 'ready' || !(await pathIsDirectory(expectedWorkingDir))) return ready === 'ready' ? 'retry' : ready;
  return 'ready';
}

export type AttachedWorktreeReadiness =
  | { status: 'ready' }
  | { status: 'retry'; worktreePath?: string };

export async function ensureAttachedWorktreeReadyForSession(
  sessionId: string,
  expectedWorkingDir: string,
): Promise<AttachedWorktreeReadiness> {
  const expectedKey = pathKey(expectedWorkingDir);
  if (!expectedKey || findManagedWorktreeRoot(expectedWorkingDir)) return { status: 'ready' };

  let binding: SessionWorktreeBinding | null;
  try {
    binding = await readSessionWorktreeBinding(sessionId);
  } catch {
    return { status: 'retry' };
  }
  if (!binding?.worktreePath) return { status: 'ready' };
  if (pathKey(binding.workingDir) !== expectedKey) return { status: 'ready' };

  if (!parseManagedWorktreePath(binding.worktreePath)) return { status: 'ready' };
  const worktreePath = path.resolve(binding.worktreePath);
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return { status: 'ready' };
  const probeScope = worktreeSendProbeScope(sessionId, worktreeKey);

  if (restoreInFlight.get(sessionId)) {
    const ready = await ensureOwnedWorktreeReady(sessionId, worktreePath);
    if (ready !== 'ready') return { status: 'retry', worktreePath };
    const restoredDir = await boundedPathIsDirectory(
      worktreePath,
      `attached-worktree-send-restored-stat:${probeScope}`,
    );
    return restoredDir === 'directory' ? { status: 'ready' } : { status: 'retry', worktreePath };
  }

  const mutating = getWorktreeRestoreMutation(sessionId);
  if (mutating) await mutating;

  let record: WorktreeRecycleRecord | null;
  try {
    record = await runBoundedWorkdirOperation(
      worktreePath,
      `attached-worktree-send-journal:${pathKey(recycleJournalRoot())}:${probeScope}`,
      5000,
      () => readRecycleRecord(worktreePath, sessionId),
    );
  } catch (error) {
    if (error instanceof InvalidRecycleRecordError) {
      const existingDir = await boundedPathIsDirectory(
        worktreePath,
        `attached-worktree-send-stat:${probeScope}`,
      );
      if (existingDir !== 'directory' || error.phase === 'removing' || error.phase === 'restoring') {
        return { status: 'retry', worktreePath };
      }
      return { status: 'ready' };
    }
    return { status: 'retry', worktreePath };
  }

  if (!isPendingExplicitHibernationRecord(record, sessionId)) {
    return { status: 'ready' };
  }

  const ready = await ensureOwnedWorktreeReady(sessionId, worktreePath);
  if (ready !== 'ready') return { status: 'retry', worktreePath };
  const restoredDir = await boundedPathIsDirectory(
    worktreePath,
    `attached-worktree-send-restored-stat:${probeScope}`,
  );
  return restoredDir === 'directory' ? { status: 'ready' } : { status: 'retry', worktreePath };
}

export async function restoreMissingManagedWorktreeForSession(sessionId: string, expectedWorkingDir: string): Promise<boolean> {
  return await getManagedWorktreeReadinessForSession(sessionId, expectedWorkingDir) === 'ready';
}

export async function prepareMissingWorkspaceRestore(sessionId: string): Promise<(() => Promise<boolean>) | null> {
  const [row] = await getDbClient().drizzle
    .select({
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!row?.workingDir || row.status !== 'active' || row.remoteHostId) return null;
  const { workingDir } = row;
  const worktreePath = findManagedWorktreeRoot(workingDir) ??
    (row.worktreePath && parseManagedWorktreePath(row.worktreePath) ? row.worktreePath : null);
  const worktreeKey = pathKey(worktreePath);
  if (!worktreePath || !worktreeKey) return null;
  const state = await boundedUnownedWorktreeStatState(
    worktreePath,
    `card-workspace-stat:${worktreeSendProbeScope(sessionId, worktreeKey)}`,
  );
  return state === 'enoent' || restoreInFlight.has(sessionId)
    ? () => ensureImWorktreeReady(sessionId, workingDir)
    : null;
}

export async function ensureImWorktreeReady(sessionId: string, workingDir: string): Promise<boolean> {
  if (!workingDir.trim()) return false;
  if (findManagedWorktreeRoot(workingDir)) {
    return await getManagedWorktreeReadinessForSession(sessionId, workingDir) === 'ready';
  }
  return (await ensureAttachedWorktreeReadyForSession(sessionId, workingDir)).status === 'ready';
}
