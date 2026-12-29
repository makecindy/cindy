import { setTimeout as delay } from 'node:timers/promises';
import { awaitAgentInputQueueSnapshotPersistence } from '../localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import {
  getSchedulerTargetLiveSession,
  getSessionLastUserActionAt,
  hasPendingSchedulerTargetInput,
  isSchedulerTargetSessionBusy,
} from '../maker-ipc/register.js';
import { pendingPrPublishFallback } from '../cindy-brain/prPublishFallback.js';
import { createQuietRunArchive, shouldKeepSilentDispatchOpen, type QuietRunArchivePorts } from './quietRunArchiveCore.js';

let inflightScheduledRunProbe: ((sessionId: string, excludeRunId?: string) => boolean) | null = null;

export function setInflightScheduledRunProbe(
  probe: ((sessionId: string, excludeRunId?: string) => boolean) | null,
): void {
  inflightScheduledRunProbe = probe;
}

const hasInflightScheduledRun = (id: string, excludeRunId?: string): boolean =>
  inflightScheduledRunProbe?.(id, excludeRunId) ?? false;

function quietQueueGates(priorHeldClientIds?: ReadonlySet<string>) {
  const isBusy = (id: string) => isSchedulerTargetSessionBusy(id, priorHeldClientIds);
  const hasPendingInput = (id: string) => hasPendingSchedulerTargetInput(id, priorHeldClientIds);
  return {
    priorHeldClientIds,
    isBusy,
    hasPendingInput,
    async waitForSettlement(id: string, isUnattended: () => boolean, excludeRunId?: string) {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (!isUnattended() || hasInflightScheduledRun(id, excludeRunId) || (!isBusy(id) && !hasPendingInput(id))) return;
        await delay(50);
      }
    },
  };
}

const quietArchivePorts: QuietRunArchivePorts = {
  ...quietQueueGates(),
  getLiveSession: id => getSchedulerTargetLiveSession(id),
  lastUserActionAt: (id: string) => getSessionLastUserActionAt(id),
  hasInflightScheduledRun,
  pendingTurnEndWork: (id: string) => pendingPrPublishFallback(id),
  flushQueueSnapshots: (id: string) => awaitAgentInputQueueSnapshotPersistence(id).catch(() => undefined),
  async shouldKeepOpen({ id, automation }) {
    if (!automation) return false;
    const activePrFollow = await getDbClient().queryOne(
      `SELECT 1 FROM schedules
       WHERE target_session_id = ? AND status = 'active' AND pr_trigger IS NOT NULL
       LIMIT 1`,
      [id],
    );
    return Boolean(activePrFollow);
  },
  async writeArchive(id, { beforeWrite, beforeCleanup, archivedAt }) {
    await patchSessionMetaInDb(id, { status: 'archived' }, { routeLockHeld: true, beforeWrite, beforeCleanup, archivedAt });
  },
  async writeDeleteUnused(id, { beforeWrite }) {
    await patchSessionMetaInDb(id, { status: 'deleted' }, { routeLockHeld: true, beforeWrite, unusedOnly: true });
  },
};

export const {
  archiveIfUntouched: archiveQuietScheduledTarget,
  deleteUnusedIfUntouched: deleteUnusedScheduledTask,
} = createQuietRunArchive(quietArchivePorts);

export async function archiveQuietSilentTask(
  id: string,
  since: number,
  archivedAt: number | null = null,
  excludeRunId?: string,
  attempt?: import('./quietRunArchiveCore.js').QuietArchiveAttempt,
  priorHeldClientIds?: ReadonlySet<string>,
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  const { archiveIfUntouched } = createQuietRunArchive({
    ...quietArchivePorts,
    ...quietQueueGates(priorHeldClientIds),
    assertOwner() {
      if (getCurrentDbClientSnapshot() !== owner) throw new Error('Task owner changed during quiet archive');
    },
    shouldKeepOpen: shouldKeepSilentDispatchOpen,
  });
  await archiveIfUntouched(id, since, archivedAt, excludeRunId, attempt);
}
