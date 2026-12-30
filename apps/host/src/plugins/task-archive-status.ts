import { eq } from 'drizzle-orm';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { readArchiveStatusForTask } from '../../../desktop/src/main/cindy-brain/taskArchiveStatusCore.js';
import { listTaskArchiveCards } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { readTaskPrRefSnapshot } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { optedInArchiveStatus } from '../../../desktop/src/main/git-context/taskArchivePrStatusCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readTaskArchiveHumanState } from '../../../desktop/src/main/localDb/historyChangeCheck.js';
import { imBindings } from '../../../desktop/src/main/localDb/schema.js';
import { taskManagementStore } from '../../../desktop/src/main/task-management/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assembledPullRequestReader } from '../assembly/git-github.js';
import type { HostAssemblyContext } from '../assembly/context.js';

function readTaskRestoredAt(sessionId: string): number | null | undefined {
  try {
    return taskManagementStore.restoredAtFor(sessionId);
  } catch {
    return null;
  }
}

export function readArchiveStatus(ctx: HostAssemblyContext, caller: HostIpcHandlerContext, id: string) {
  const account = getCurrentDbClientSnapshot();
  if (!account || account.userId !== caller.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Account unavailable');
  const db = account.client.drizzle;
  const current = () => {
    const stamp = ctx.localDbAdmission.readOwnerStamp();
    return getCurrentDbClientSnapshot() === account && !ctx.localDbAdmission.isOwnerBoundaryPending() &&
      stamp.dataOwnerId === caller.owner.dataOwnerId && stamp.ownerGeneration === caller.owner.ownerGeneration;
  };
  const unbound = () => !db.select({ id: imBindings.targetSessionId }).from(imBindings).where(eq(imBindings.targetSessionId, id)).limit(1).get();
  if (!current()) throwIpcError('OWNER_CHANGED', 'Account changed');
  const initiallyUnbound = unbound();
  caller.registerReplyCheck?.(() => current() && unbound() === initiallyUnbound);
  return readArchiveStatusForTask(id, {
    eligible: () => current() && unbound(),
    cards: session => listTaskArchiveCards(session, db),
    restoredAt: readTaskRestoredAt,
    revision: session => readTaskArchiveHumanState(session, account.client),
    async status(session, keys) {
      const refs = readTaskPrRefSnapshot(session, account.client);
      const signature = JSON.stringify(refs);
      const check = () => current() && unbound() && JSON.stringify(readTaskPrRefSnapshot(session, account.client)) === signature;
      if (!current() || !unbound()) return { status: 'disabled' };
      caller.registerReplyCheck?.(check);
      const result = await optedInArchiveStatus(refs, keys, batch =>
        assembledPullRequestReader(ctx).statuses(caller, batch, undefined, false));
      return check() ? result : { status: 'disabled' };
    },
  });
}
