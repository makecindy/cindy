import { setTimeout as delay } from 'node:timers/promises';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { createQuietRunArchive, type QuietRunArchivePorts } from '../../../desktop/src/main/scheduler-host/quietRunArchiveCore.js';

type HostQuietArchivePorts = Pick<QuietRunArchivePorts, 'lastUserActionAt' | 'isBusy' | 'hasPendingInput' | 'flushQueueSnapshots' | 'afterDeleteUnused' | 'shouldKeepOpen'> & {
  assertOwner(): void;
  isProfileHeld?(): boolean;
  publish(id: string, archivedAt: number | null): void;
  publishDeleted?(id: string): void;
};

/** Bind the shared quiet archive to the Host's in-process database and queue. */
export function createHostQuietRunArchive(ports: HostQuietArchivePorts) {
  const assertWritable = () => {
    ports.assertOwner();
    if (ports.isProfileHeld?.()) {
      throw Object.assign(new Error('Host profile is held by Desktop'), { code: 'PRECONDITION_FAILED' });
    }
  };
  return createQuietRunArchive({
    ...ports,
    async waitForSettlement(id, since) {
      // The runner sees the vendor terminal before the Host coordinator
      // finishes settling the claimed input. Let settlement catch up before
      // taking the route lock, for at most two seconds and while untouched.
      for (let attempt = 0; attempt < 40; attempt++) {
        if (ports.isProfileHeld?.()) return;
        if ((ports.lastUserActionAt(id) ?? 0) >= since || (!ports.isBusy(id) && !ports.hasPendingInput(id))) return;
        await delay(50);
        ports.assertOwner();
      }
    },
    async writeArchive(id, { beforeWrite, archivedAt }) {
      if (ports.isProfileHeld?.()) return;
      const db = getDbClient();
      // The Host's transaction starts synchronously in this process. Keep the
      // last activity check and starting the transaction in one JS turn.
      beforeWrite();
      if (ports.isProfileHeld?.()) return;
      const result = await db.tx('sessions.setTerminalStatus', { sessionId: id, status: 'archived', archivedAt });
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
