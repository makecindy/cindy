import { setTimeout as delay } from 'node:timers/promises';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { pendingPrPublishFallback } from '../../../desktop/src/main/cindy-brain/prPublishFallback.js';
import { createQuietRunArchive, type QuietRunArchivePorts } from '../../../desktop/src/main/scheduler-host/quietRunArchiveCore.js';

type HostQuietArchivePorts = Pick<
  QuietRunArchivePorts,
  | 'getLiveSession'
  | 'lastUserActionAt'
  | 'isBusy'
  | 'hasPendingInput'
  | 'hasInflightScheduledRun'
  | 'pendingTurnEndWork'
  | 'flushQueueSnapshots'
  | 'afterDeleteUnused'
  | 'shouldKeepOpen'
  | 'priorHeldClientIds'
> & {
  assertOwner(): void;
  isProfileHeld?(): boolean;
  publish(id: string, archivedAt: number | null): void;
  publishDeleted?(id: string): void;
};

export function createHostQuietRunArchive(ports: HostQuietArchivePorts) {
  const assertWritable = () => {
    ports.assertOwner();
    if (ports.isProfileHeld?.()) {
      throw Object.assign(new Error('Host profile is held by Desktop'), { code: 'PRECONDITION_FAILED' });
    }
  };
  return createQuietRunArchive({
    pendingTurnEndWork: (id: string) => pendingPrPublishFallback(id),
    ...ports,
    async waitForSettlement(id, isUnattended, excludeRunId) {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (ports.isProfileHeld?.()) return;
        if (
          !isUnattended() ||
          ports.hasInflightScheduledRun(id, excludeRunId) ||
          (!ports.isBusy(id) && !ports.hasPendingInput(id))
        ) return;
        await delay(50);
        ports.assertOwner();
      }
    },
    async writeArchive(id, { beforeWrite, archivedAt }) {
      if (ports.isProfileHeld?.()) return;
      const db = getDbClient();
      const assertArchiveWrite = () => {
        beforeWrite();
        assertWritable();
      };
      assertArchiveWrite();
      const result = await db.tx('sessions.setTerminalStatus', { sessionId: id, status: 'archived', archivedAt },
        undefined, assertArchiveWrite);
      ports.assertOwner();
      cleanupSessionRuntimeForTerminalStatus(id, 'archived');
      ports.publish(id, result.archivedAt);
    },
    async writeDeleteUnused(id, { beforeWrite }) {
      assertWritable();
      const db = getDbClient();
      beforeWrite();
      assertWritable();
      await db.tx('sessions.setTerminalStatus', { sessionId: id, status: 'deleted', unusedOnly: true });
      ports.assertOwner();
      cleanupSessionRuntimeForTerminalStatus(id, 'deleted');
      ports.publishDeleted?.(id);
    },
  });
}
