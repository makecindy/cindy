import { currentDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import { activeDataOwnerId } from '../ownerContext.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { setSessionRestoreObserver } from '../localDb/sessionRestoreRetention.js';
import { recordTaskArchiveRestores } from './restoreObserver.js';
import {
  patchSessionMetaInDb,
  setSessionsStatusInDb,
  type SessionStatusChangeRow,
} from '../localDb/ipc/sessions.js';
import { isProvisionalSession } from '../localDb/provisionalSessions.js';
import { createLogger } from '../logger.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { isHandoffTakenOverByUser, loadBotCreatedIds } from './botArchiveContext.js';
import { createTaskArchiveEngine } from './engine.js';
import { createTaskArchiveScheduler } from './scheduler.js';
import {
  ARCHIVE_CANDIDATE_SELECT,
  safeArchiveSkipReason,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from './eligibility.js';
import { inspectPhysicalWorktree } from './physicalWorktree.js';
import { taskManagementScope, taskManagementStore } from './store.js';
import type { TaskArchiveNotice, TaskArchiveSettings } from '../../shared/taskManagement.js';

const log = createLogger('task-management');
let runtime: {
  busy(id: string): boolean;
  waiting(id: string): boolean;
  pending(id: string): Promise<boolean>;
} | null = null;
let platform: {
  canRun(): boolean;
  protection(): ArchiveProtection;
  notice(value: TaskArchiveNotice): void;
  settingsChanged(): void;
} | null = null;
const unavailable: ArchiveProtection = {
  ready: false,
  viewed: new Set(),
  drafts: new Set(),
  remoteUnknown: false,
};
export function isProjectProtectedFromHibernation(id: string): boolean {
  if (!runtime || !platform?.canRun()) return true;
  const state = platform.protection();
  return !state.ready || state.remoteUnknown || state.viewed.has(id) || state.drafts.has(id) ||
    runtime.waiting(id) || isTaskBusyForArchive(id);
}
export function isTaskBusyForArchive(id: string): boolean {
  return !runtime || runtime.busy(id) || isProvisionalSession(id);
}
export async function isTaskWaitingOrPendingForArchive(id: string): Promise<boolean> {
  if (!runtime) return true;
  if (runtime.waiting(id)) return true;
  return runtime.pending(id);
}

async function hasActiveErrorTail(sessionId: string): Promise<boolean> {
  const row = await getDbClient().queryOne<{ role: string }>(
    'SELECT role FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
    [sessionId],
  );
  return row?.role === 'error';
}

class SafeArchiveSkippedError extends Error {
  constructor(
    readonly sessionId: string,
    readonly reason: string,
  ) {
    super(`Safe archive skipped ${sessionId}: ${reason}`);
  }
}

function liveSafeArchiveSkipReason(id: string): string | null {
  const protection = platform ? platform.protection() : unavailable;
  if (protection.viewed.has(id)) return 'viewed';
  if (protection.drafts.has(id)) return 'draft';
  if (runtime?.waiting(id)) return 'pending';
  if (isTaskBusyForArchive(id)) return 'running';
  if (!protection.ready || protection.remoteUnknown) return 'unknown';
  return null;
}

async function evaluateSafeArchiveSkip(id: string): Promise<string | null> {
  const row = await getDbClient().queryOne<ArchiveCandidateRow>(
    `${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`,
    [id],
  );
  const quickReason = safeArchiveSkipReason(row, {
    protection: platform ? platform.protection() : unavailable,
    busy: isTaskBusyForArchive(id),
    waiting: runtime?.waiting(id) ?? false,
  });
  if (quickReason) return quickReason;
  const [pending, hasErrorTail, userEngaged, physicalWorktreeReason] = await Promise.all([
    runtime ? runtime.pending(id) : Promise.resolve(true),
    hasActiveErrorTail(id),
    isHandoffTakenOverByUser(id),
    inspectPhysicalWorktree(row),
  ]);
  const liveOrPending = safeArchiveSkipReason(row, {
    protection: platform ? platform.protection() : unavailable,
    busy: isTaskBusyForArchive(id),
    waiting: runtime?.waiting(id) ?? false,
    pending,
  });
  if (liveOrPending) return liveOrPending;
  if (physicalWorktreeReason) return physicalWorktreeReason;
  return safeArchiveSkipReason(row, {
    protection: platform ? platform.protection() : unavailable,
    busy: isTaskBusyForArchive(id),
    waiting: runtime?.waiting(id) ?? false,
    pending,
    hasErrorTail,
    userEngaged,
  });
}

export async function archiveSessionsSafely(
  sessionIds: string[],
  options: { beforeMutation?: () => Promise<void> } = {},
): Promise<{
  changed: SessionStatusChangeRow[];
  skipped: Array<{ sessionId: string; reason: string }>;
}> {
  const safeIds: string[] = [];
  const skipped: Array<{ sessionId: string; reason: string }> = [];
  for (const id of sessionIds) {
    const reason = await evaluateSafeArchiveSkip(id);
    if (reason) skipped.push({ sessionId: id, reason });
    else safeIds.push(id);
  }
  if (safeIds.length === 0) return { changed: [], skipped };
  const guardUnderRouteLock = (ids: string[]) => {
    let validated = false;
    return async () => {
      await options.beforeMutation?.();
      if (!validated) {
        validated = true;
        for (const id of ids) {
          const reason = await evaluateSafeArchiveSkip(id);
          if (reason) throw new SafeArchiveSkippedError(id, reason);
        }
        return;
      }
      for (const id of ids) {
        const reason = liveSafeArchiveSkipReason(id);
        if (reason) throw new SafeArchiveSkippedError(id, reason);
      }
    };
  };
  try {
    const changed = await setSessionsStatusInDb(safeIds, 'archived', {
      isBusyForArchive: isTaskBusyForArchive,
      beforeMutation: guardUnderRouteLock(safeIds),
      requireNoWorktree: true,
    });
    return { changed, skipped };
  } catch (err) {
    if (
      !(err instanceof SafeArchiveSkippedError) &&
      (!isIpcError(err) ||
        (err.code !== 'PRECONDITION_FAILED' && err.code !== 'NOT_FOUND') ||
        err.message.includes('owner changed'))
    ) {
      throw err;
    }
    const changed: SessionStatusChangeRow[] = [];
    for (const id of safeIds) {
      const reason = await evaluateSafeArchiveSkip(id);
      if (reason) {
        skipped.push({ sessionId: id, reason });
        continue;
      }
      try {
        const rows = await setSessionsStatusInDb([id], 'archived', {
          isBusyForArchive: isTaskBusyForArchive,
          beforeMutation: guardUnderRouteLock([id]),
          requireNoWorktree: true,
        });
        changed.push(...rows);
      } catch (itemErr) {
        if (itemErr instanceof SafeArchiveSkippedError) {
          skipped.push({ sessionId: id, reason: itemErr.reason });
        } else if (
          isIpcError(itemErr) &&
          (itemErr.code === 'PRECONDITION_FAILED' || itemErr.code === 'NOT_FOUND') &&
          !itemErr.message.includes('owner changed')
        ) {
          const postReason = await evaluateSafeArchiveSkip(id).catch(() => 'unknown');
          const fallbackReason =
            postReason ??
            (itemErr.code === 'NOT_FOUND'
              ? 'not_found'
              : itemErr.message.includes('Task has a worktree')
                ? 'worktree'
                : itemErr.message.includes('Worktree references are temporarily unavailable')
                  || itemErr.message.includes('Task workspace changed')
                  ? 'unknown'
                  : itemErr.message.includes('still running')
                    ? 'running'
                    : 'managed');
          skipped.push({ sessionId: id, reason: fallbackReason });
        } else {
          throw itemErr;
        }
      }
    }
    return { changed, skipped };
  }
}
export const taskArchiveEngine = createTaskArchiveEngine({
  scope: () => {
    const scope = taskManagementScope();
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== activeDataOwnerId())
      throw new Error('TASK_ARCHIVE_DATABASE_NOT_READY');
    return `${scope}:${db.clientEpoch}`;
  },
  ownerId: () => activeDataOwnerId()!,
  settings: taskManagementStore.read,
  restoredAt: taskManagementStore.restoredAt,
  canRun: () => platform?.canRun() ?? false,
  countActive: async () => {
    const row = await getDbClient().queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sessions WHERE status = 'active'",
    );
    return row?.count ?? 0;
  },
  list: (afterId) =>
    getDbClient().query<ArchiveCandidateRow>(
      `${ARCHIVE_CANDIDATE_SELECT}
    WHERE s.status = 'active' AND s.id > ? ORDER BY s.id LIMIT 128`,
      [afterId],
    ),
  read: (id) =>
    getDbClient().queryOne<ArchiveCandidateRow>(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]),
  protection: () => (runtime && platform ? platform.protection() : unavailable),
  busy: isTaskBusyForArchive,
  waiting: (id) => runtime?.waiting(id) ?? false,
  pending: (id) => (runtime ? runtime.pending(id) : Promise.resolve(true)),
  withLock: withSessionRouteLock,
  archive: async (id, cutoff, beforeWrite, expectedWorkingDir) => {
    const row = await patchSessionMetaInDb(
      id,
      { status: 'archived' },
      { routeLockHeld: true, beforeWrite, idleArchiveCutoff: cutoff, expectedWorkingDir },
    );
    return Date.parse(row.updatedAt);
  },
  restore: async (id, beforeWrite) => {
    await patchSessionMetaInDb(id, { status: 'active' }, { routeLockHeld: true, beforeWrite });
  },
  notice: (value) => platform?.notice(value),
  now: Date.now,
  warn: () => log.warn('Idle task archive check skipped or interrupted'),
  worktreeKeepReason: inspectPhysicalWorktree,
  loadBotCreatedIds: () => loadBotCreatedIds(),
  isUserTakenOver: (id) => isHandoffTakenOverByUser(id),
});
const scheduler = createTaskArchiveScheduler({
  check: taskArchiveEngine.check,
  settled: taskArchiveEngine.settled,
  invalidate: taskArchiveEngine.invalidate,
  warn: () => log.warn('Idle task archive scheduling interrupted'),
});

export function refreshTaskArchiveReadiness(): void {
  let ready = false;
  try {
    ready = Boolean(runtime && platform?.canRun() && platform.protection().ready);
  } catch {
  }
  scheduler.setReady(ready);
}
export function requestTaskArchiveCheck(force = true): void {
  refreshTaskArchiveReadiness();
  scheduler.request(force);
}

export async function updateTaskArchiveSettings(patch: Partial<TaskArchiveSettings> | null) {
  const check = currentDeviceOperation();
  check?.();
  const scope = taskManagementScope();
  taskArchiveEngine.invalidate();
  const value =
    patch === null ? await taskManagementStore.reset(check) : await taskManagementStore.update(patch, check);
  check?.();
  if (scope !== taskManagementScope()) throw new Error('TASK_ARCHIVE_SCOPE_CHANGED');
  platform?.settingsChanged();
  requestTaskArchiveCheck();
  return value;
}

export function configureTaskArchivePlatform(next: typeof platform): void {
  platform = next;
  setSessionRestoreObserver(next ? recordTaskArchiveRestores : null);
  refreshTaskArchiveReadiness();
}
export function configureTaskArchiveRuntime(next: typeof runtime): void {
  scheduler.setReady(false);
  runtime = next;
  taskArchiveEngine.invalidate();
  refreshTaskArchiveReadiness();
}
