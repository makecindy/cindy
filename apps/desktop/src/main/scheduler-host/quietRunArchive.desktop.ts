import { setTimeout as delay } from 'node:timers/promises';
import { awaitAgentInputQueueSnapshotPersistence } from '../localDb/agentInputQueueSnapshots.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import {
  getSessionLastUserActionAt,
  hasPendingSchedulerTargetInput,
  isSchedulerTargetSessionBusy,
} from '../maker-ipc/register.js';
import { isWorktreeDirty } from '../worktree/dirty.js';
import { createQuietRunArchive } from './quietRunArchiveCore.js';

const quietArchivePorts = {
  lastUserActionAt: (id: string) => getSessionLastUserActionAt(id),
  isBusy: (id: string) => isSchedulerTargetSessionBusy(id),
  hasPendingInput: (id: string) => hasPendingSchedulerTargetInput(id),
  async waitForSettlement(id: string, since: number) {
    // Coordinator rollback after a pre-dispatch cancel (or terminal turn settlement) may
    // still be unwinding for a tick after runner.fire resolves. Wait briefly while untouched.
    for (let attempt = 0; attempt < 40; attempt++) {
      if (
        (getSessionLastUserActionAt(id) ?? 0) >= since ||
        (!isSchedulerTargetSessionBusy(id) && !hasPendingSchedulerTargetInput(id))
      ) return;
      await delay(50);
    }
  },
  flushQueueSnapshots: (id: string) => awaitAgentInputQueueSnapshotPersistence(id).catch(() => undefined),
  async writeArchive(id: string, { beforeWrite, archivedAt }: { beforeWrite(): void; archivedAt: number | null }) {
    await patchSessionMetaInDb(id, { status: 'archived' }, { routeLockHeld: true, beforeWrite, archivedAt });
  },
  async writeDeleteUnused(id: string, { beforeWrite }: { beforeWrite(): void }) {
    await patchSessionMetaInDb(id, { status: 'deleted' }, { routeLockHeld: true, beforeWrite, unusedOnly: true });
  },
};

export const {
  targetStatus: readScheduledTargetStatus,
  targetArchivedAt: readScheduledTargetArchivedAt,
  archiveIfUntouched: archiveQuietScheduledTarget,
  deleteUnusedIfUntouched: deleteUnusedScheduledTask,
} = createQuietRunArchive(quietArchivePorts);

/**
 * Auto-archive for non-scheduler silent tasks (e.g. `send_to_session(create, silent: true)`).
 * Protects dirty worktrees so uncommitted code changes are never silently stashed/recycled.
 */
export const {
  archiveIfUntouched: archiveQuietSilentTask,
} = createQuietRunArchive({
  ...quietArchivePorts,
  async shouldKeepOpen(row) {
    if (!row.worktreePath) return false;
    return await isWorktreeDirty(row.worktreePath).catch(() => true);
  },
});
