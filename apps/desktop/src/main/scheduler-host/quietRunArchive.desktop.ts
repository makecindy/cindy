import { setTimeout as delay } from 'node:timers/promises';
import { awaitAgentInputQueueSnapshotPersistence } from '../localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import {
  getSessionLastUserActionAt,
  hasPendingSchedulerTargetInput,
  isSchedulerTargetSessionBusy,
} from '../maker-ipc/register.js';
import { createQuietRunArchive, shouldKeepSilentDispatchOpen } from './quietRunArchiveCore.js';

let inflightScheduledRunProbe: ((sessionId: string, excludeRunId?: string) => boolean) | null = null;

export function setInflightScheduledRunProbe(
  probe: ((sessionId: string, excludeRunId?: string) => boolean) | null,
): void {
  inflightScheduledRunProbe = probe;
}

const hasInflightScheduledRun = (id: string, excludeRunId?: string): boolean =>
  inflightScheduledRunProbe?.(id, excludeRunId) ?? false;

const quietArchivePorts = {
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

export async function archiveQuietSilentTask(
  ...args: Parameters<typeof archiveQuietScheduledTarget>
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  const { archiveIfUntouched } = createQuietRunArchive({
    ...quietArchivePorts,
    assertOwner() {
      if (getCurrentDbClientSnapshot() !== owner) throw new Error('Task owner changed during quiet archive');
    },
    shouldKeepOpen: shouldKeepSilentDispatchOpen,
  });
  await archiveIfUntouched(...args);
}
