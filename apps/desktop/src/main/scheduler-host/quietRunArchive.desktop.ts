import { setTimeout as delay } from 'node:timers/promises';
import { awaitAgentInputQueueSnapshotPersistence } from '../localDb/agentInputQueueSnapshots.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { getMakerIfReady } from '../maker-host/index.js';
import {
  getSessionLastUserActionAt,
  hasPendingSchedulerTargetInput,
  isSchedulerTargetSessionBusy,
} from '../maker-ipc/register.js';
import { isWorktreeDirty } from '../worktree/dirty.js';
import { createQuietRunArchive } from './quietRunArchiveCore.js';

let inflightScheduledRunProbe: ((sessionId: string, excludeRunId?: string) => boolean) | null = null;

export function setInflightScheduledRunProbe(
  probe: ((sessionId: string, excludeRunId?: string) => boolean) | null,
): void {
  inflightScheduledRunProbe = probe;
}

const hasInflightScheduledRun = (id: string, excludeRunId?: string): boolean =>
  inflightScheduledRunProbe?.(id, excludeRunId) ?? false;

const quietArchivePorts = {
  getLiveSession: (id: string) => getMakerIfReady()?.getSession(id),
  lastUserActionAt: (id: string) => getSessionLastUserActionAt(id),
  isBusy: (id: string) => isSchedulerTargetSessionBusy(id),
  hasPendingInput: (id: string) => hasPendingSchedulerTargetInput(id),
  hasInflightScheduledRun: (id: string, excludeRunId?: string) => hasInflightScheduledRun(id, excludeRunId),
  async waitForSettlement(id: string, since: number, excludeRunId?: string) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (
        (getSessionLastUserActionAt(id) ?? 0) >= since ||
        hasInflightScheduledRun(id, excludeRunId) ||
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
  archiveIfUntouched: archiveQuietScheduledTarget,
  deleteUnusedIfUntouched: deleteUnusedScheduledTask,
} = createQuietRunArchive(quietArchivePorts);

export const {
  archiveIfUntouched: archiveQuietSilentTask,
} = createQuietRunArchive({
  ...quietArchivePorts,
  async shouldKeepOpen(row) {
    if (!row.worktreePath) return false;
    return await isWorktreeDirty(row.worktreePath).catch(() => true);
  },
});
