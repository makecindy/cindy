import { setTimeout as delay } from 'node:timers/promises';
import { awaitAgentInputQueueSnapshotPersistence } from '../localDb/agentInputQueueSnapshots.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import {
  getSessionLastUserActionAt,
  hasPendingSchedulerTargetInput,
  isSchedulerTargetSessionBusy,
} from '../maker-ipc/register.js';
import { createQuietRunArchive } from './quietRunArchiveCore.js';

export const {
  targetStatus: readScheduledTargetStatus,
  targetArchivedAt: readScheduledTargetArchivedAt,
  archiveIfUntouched: archiveQuietScheduledTarget,
  deleteUnusedIfUntouched: deleteUnusedScheduledTask,
} = createQuietRunArchive({
  lastUserActionAt: id => getSessionLastUserActionAt(id),
  isBusy: id => isSchedulerTargetSessionBusy(id),
  hasPendingInput: id => hasPendingSchedulerTargetInput(id),
  async waitForSettlement(id, since) {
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
  flushQueueSnapshots: id => awaitAgentInputQueueSnapshotPersistence(id).catch(() => undefined),
  async writeArchive(id, { beforeWrite, archivedAt }) {
    await patchSessionMetaInDb(id, { status: 'archived' }, { routeLockHeld: true, beforeWrite, archivedAt });
  },
  async writeDeleteUnused(id, { beforeWrite }) {
    await patchSessionMetaInDb(id, { status: 'deleted' }, { routeLockHeld: true, beforeWrite, unusedOnly: true });
  },
});
