import { matchesHostIpcOwnerStamp, ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import { createOrcaSavedTeamsIpc } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsIpcCore.js';
import { createOrcaSavedTeamsJsonService } from '../../../desktop/src/main/maker-ipc/orcaSavedTeamsJsonCore.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const snapshotFields = {
  'result|0.snapshot': { revision: 'required', favorites: 'required', legacyImport: 'required' },
  'result|0.snapshot.favorites[]': { id: 'required', name: 'required', createdAt: 'required', members: 'required', revision: 'required' },
  'result|0.snapshot.favorites[].members[]': {
    role: 'required', botId: 'optional', agent: 'required', model: 'required', modelGroup: 'optional', effort: 'optional',
    fast: 'optional', providerId: 'required', workerPermissionMode: 'optional', followsWorkerPermissionDefault: 'optional',
    executionDeviceId: 'optional', agentDeviceId: 'optional', workingDir: 'optional', projectPath: 'optional',
    worktree: 'optional', workerDialogue: 'optional',
  },
  'result|0.snapshot.favorites[].members[].worktree': { sourceBranch: 'required' },
  'result|0.snapshot.legacyImport': { importedCount: 'required' },
  'result|1': { ok: 'required', reason: 'required' },
} as const;

const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createOrcaSavedTeamsJsonService>>();

function ownerFor(ctx: HostAssemblyContext) {
  const stamp = ctx.localDbAdmission.readOwnerStamp();
  return ctx.localDbAdmission.isOwnerBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
}

export function getHostOrcaSavedTeamsService(ctx: HostAssemblyContext) {
  let service = services.get(ctx);
  if (!service) {
    service = createOrcaSavedTeamsJsonService({
      profileDir: ctx.profileDir, owner: () => ownerFor(ctx), canImport: false,
      onChange: (revision, ownerStamp) =>
        ctx.publish({ type: 'plugin_push', channel: ORCA_SAVED_TEAMS_CHANGED, payload: revision, ownerStamp }),
    });
    services.set(ctx, service);
  }
  return service();
}

export const orcaSavedTeamsAssembly = {
  family: 'orca-saved-teams',
  resultFields: {
    'maker:orca-saved-teams:apply': {
      'result|0': { ok: 'required', snapshot: 'required', valueId: 'optional' },
      ...snapshotFields,
    },
    'maker:orca-saved-teams:get': {
      'result|0': { ok: 'required', snapshot: 'required', canImport: 'required' },
      ...snapshotFields,
    },
  },
  nativeOwnerPushChannels: [{ channel: ORCA_SAVED_TEAMS_CHANGED, stampedOnly: true }],
  replyChannels: ['maker:orca-saved-teams:get', 'maker:orca-saved-teams:apply'],
  replyScope: () => captureReplyIdentity(),
  bind(ctx) {
    const owner = () => ownerFor(ctx);
    const ipc = createOrcaSavedTeamsIpc({ owner, service: () => getHostOrcaSavedTeamsService(ctx), allowImport: false });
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
