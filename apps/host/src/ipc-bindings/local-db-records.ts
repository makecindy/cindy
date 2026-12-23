import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { removeRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { writeWindowMessageAgentMeta } from '../../../desktop/src/main/localDb/messageMutations.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '../agent/session-move.js';
import type { HostAssemblyEvent } from '../assembly/context.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostIpcBinding, ResultFields } from './index.js';

export function createLocalDbRecordsBindings(admission: HostTaskWriteAdmissionDeps, publish: (event: HostAssemblyEvent) => void) {
  function capture(ctx: HostIpcHandlerContext) {
    const assertAdmission = captureHostTaskWriteAdmission(admission, ctx);
    assertAdmission();
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'The session database is not ready');
    const isCurrent = () => !admission.isOwnerBoundaryPending()
      && matchesHostIpcOwnerStamp(ctx.owner, admission.readOwnerStamp())
      && snapshot.userId === ctx.owner.dataOwnerId
      && snapshot === getCurrentDbClientSnapshot();
    const assertCommit = () => {
      assertAdmission();
      if (!isCurrent()) throw new HostIpcOwnerScopeChangedError();
    };
    return { client: snapshot.client, assertCommit, isCurrent };
  }

  return {
    async 'local-db:messages:updateAgentMeta'([session, clientId, metadata], ctx) {
      const scope = capture(ctx);
      await writeWindowMessageAgentMeta(scope.client, requireString(session, 'sessionId'),
        requireString(clientId, 'clientId'), metadata, scope.assertCommit);
    },
    async 'local-db:recent-workdirs:remove'([input], ctx) {
      const scope = capture(ctx);
      const raw = requireString((input as { path: unknown }).path, 'path');
      const { deleted } = await removeRecentWorkdir(raw, process.platform, scope.assertCommit, scope.client);
      if (deleted && scope.isCurrent()) {
        publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL,
          ownerStamp: ctx.owner, payload: {} });
      }
      return { deleted };
    },
  } satisfies Record<string, HostIpcBinding>;
}

export const LOCAL_DB_RECORDS_RESULT_FIELDS = {
  'local-db:recent-workdirs:remove': { result: { deleted: 'required' } satisfies ResultFields<{ deleted: boolean }> },
} as const;
