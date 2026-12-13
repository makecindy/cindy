import originalFs from 'original-fs';

import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { broadcastWorktreeChanged } from '../localDb/ipc/sessions.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { getSchedulerIfInitialized } from '../scheduler-host/index.desktop.js';
import { isTaskBusyForArchive, isTaskWaitingOrPendingForArchive } from '../task-management/service.js';
import { hibernateManagedWorktreeWith } from '../worktree/hibernateWorktreeCore.js';
import { WorktreeManager } from '../worktree/index.js';
import { withLegacyWorktreeRuntimeGuard } from '../worktree/legacyRuntimeGuard.js';
import { withLocalProjectContext } from './createProject.js';
import {
  createHibernateTaskWorktreeService,
  type HibernateTaskWorktree,
  type HibernateTaskWorktreePorts,
  type HibernateTaskWorktreeResult,
} from './hibernateTaskWorktreeCore.js';

export function createHibernateTaskWorktreeHost(): HibernateTaskWorktree {
  return createHibernateTaskWorktreeService(desktopHibernationPorts());
}

export function desktopHibernationPorts(): HibernateTaskWorktreePorts {
  return {
    fsOps: originalFs.promises,
    withAccountContext: (callerSessionId, run) =>
      withLocalProjectContext<Omit<Extract<HibernateTaskWorktreeResult, { ok: true }>, 'ok'>>(
        callerSessionId,
        async ({ client, owner, assertCurrent }) => {
          if (!owner.dataOwnerId) {
            return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Cindy account owner is not ready.' };
          }
          return run({ client, ownerId: owner.dataOwnerId, assertCurrent });
        },
      ),
    getScheduler: () => getSchedulerIfInitialized(),
    getWorktreeForSession: async (sessionId) => WorktreeManager.getForSession(sessionId),
    isSessionBusy: (sessionId) => isTaskBusyForArchive(sessionId),
    isSessionWaitingOrPending: (sessionId) => isTaskWaitingOrPendingForArchive(sessionId),
    isSessionSharedTaskActive: (sessionId) => isSessionSharedTaskActive(sessionId),
    hasLiveRuntime: (sessionId) => Boolean(getMakerIfReady()?.getSession(sessionId)),
    quiesceIdleRuntime: async (sessionId) => {
      const maker = getMakerIfReady();
      const live = maker?.getSession(sessionId);
      if (!maker || !live) return;
      await withRehydrateCloseSuppressed(sessionId, () =>
        maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true }),
      );
    },
    hibernateWorktree: (meta, params) =>
      hibernateManagedWorktreeWith(
        meta,
        {
          fsOps: originalFs.promises,
          ownerId: params.ownerId,
          assertAdmission: params.assertAdmission,
          withRuntimeGuard: withLegacyWorktreeRuntimeGuard,
          withScheduleFence: params.withScheduleFence,
          canHibernate: params.canHibernate,
          isSessionRuntimeAlive: (id) => Boolean(getMakerIfReady()?.getSession(id)),
          onRemoved: params.onRemoved,
        },
        params.options,
      ),
    onWorktreeChanged: (sessionId) => broadcastWorktreeChanged(sessionId),
  };
}
