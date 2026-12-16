import { currentDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import { activeDataOwnerId } from '../ownerContext.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { setSessionRestoreObserver } from '../localDb/sessionRestoreRetention.js';
import { recordTaskArchiveRestores } from './restoreObserver.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { isProvisionalSession } from '../localDb/provisionalSessions.js';
import { createLogger } from '../logger.js';
import { createTaskArchiveEngine } from './engine.js';
import { createTaskArchiveScheduler } from './scheduler.js';
import {
  ARCHIVE_CANDIDATE_SELECT,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from './eligibility.js';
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
  archive: async (id, cutoff, beforeWrite) => {
    const row = await patchSessionMetaInDb(
      id,
      { status: 'archived' },
      { routeLockHeld: true, beforeWrite, idleArchiveCutoff: cutoff },
    );
    return Date.parse(row.updatedAt);
  },
  restore: async (id, beforeWrite) => {
    await patchSessionMetaInDb(id, { status: 'active' }, { routeLockHeld: true, beforeWrite });
  },
  notice: (value) => platform?.notice(value),
  now: Date.now,
  warn: () => log.warn('Idle task archive check skipped or interrupted'),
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
