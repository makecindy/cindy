import { matchesHostIpcOwnerStamp, ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import { createOrcaSavedTeamsIpc } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsIpcCore.js';
import { createOrcaSavedTeamsJsonService } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsJsonCore.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const orcaSavedTeamsAssembly = {
  family: 'orca-saved-teams',
  resultFields: {},
  nativeOwnerPushChannels: [{ channel: ORCA_SAVED_TEAMS_CHANGED, stampedOnly: true }],
  replyChannels: ['maker:orca-saved-teams:get', 'maker:orca-saved-teams:apply'],
  replyScope: () => captureReplyIdentity(),
  bind(ctx) {
    const owner = () => {
      const stamp = ctx.localDbAdmission.readOwnerStamp();
      return ctx.localDbAdmission.isOwnerBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
    };
    const service = createOrcaSavedTeamsJsonService({
      profileDir: ctx.profileDir, owner, canImport: false,
      onChange: (revision, ownerStamp) =>
        ctx.publish({ type: 'plugin_push', channel: ORCA_SAVED_TEAMS_CHANGED, payload: revision, ownerStamp }),
    });
    const ipc = createOrcaSavedTeamsIpc({ owner, service, allowImport: false });
    return {
      'maker:orca-saved-teams:get': ([stamp], request) => {
        request.assertCallerAuthorized?.();
        request.registerReplyCheck?.(() => !request.signal.aborted && matchesHostIpcOwnerStamp(request.owner, owner()));
        return ipc.get(stamp as OrcaSavedTeamsOwner);
      },
      'maker:orca-saved-teams:apply': ([stamp, operation], request) => {
        const assertAdmission = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
        request.registerReplyCheck?.(() => !request.signal.aborted && matchesHostIpcOwnerStamp(request.owner, owner()));
        return ipc.apply(stamp as OrcaSavedTeamsOwner, operation as OrcaSavedTeamsMutation, () => {
          request.assertCallerAuthorized?.();
          assertAdmission();
        });
      },
    };
  },
} satisfies HostFamilyAssembly;
