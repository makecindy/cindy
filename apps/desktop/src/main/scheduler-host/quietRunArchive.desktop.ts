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
} = createQuietRunArchive({
  lastUserActionAt: id => getSessionLastUserActionAt(id),
  isBusy: id => isSchedulerTargetSessionBusy(id),
  hasPendingInput: id => hasPendingSchedulerTargetInput(id),
  async writeArchive(id, { beforeWrite, archivedAt }) {
    await patchSessionMetaInDb(id, { status: 'archived' }, { routeLockHeld: true, beforeWrite, archivedAt });
  },
});
