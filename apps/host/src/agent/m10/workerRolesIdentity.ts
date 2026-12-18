import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { WorkerRolesIdentity } from '../../../../desktop/src/main/maker-ipc/workerRolesCore.js';
import { createWorkerRolesStage5 } from '../../assembly/worker-roles-stage5.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureDevice, captureWindow, current, type OperationAuthority } from './deviceOperationOrigin.js';

type Stage = Parameters<typeof createWorkerRolesStage5<WorkerRolesIdentity>>[0];
type Channel = typeof ORCA_WORKER_ROLES_GET | typeof ORCA_WORKER_ROLES_APPLY;

export function createWorkerRolesIdentity(ports: OperationAuthority & Pick<Stage, 'getOrca' | 'held'> & {
  mirror: NonNullable<Stage['mirror']>;
}) {
  async function invoke(channel: Channel, args: readonly unknown[], request?: HostIpcHandlerContext,
    registerReply?: (check: () => boolean) => void) {
    const scope = request ? captureWindow(ports, request) : captureDevice(ports, channel);
    const db = getCurrentDbClientSnapshot();
    const orca = ports.getOrca();
    const account = () => {
      if (!db || db.userId !== scope.owner.dataOwnerId || db !== getCurrentDbClientSnapshot() ||
          !orca || orca !== ports.getOrca() || orca.workerRolesOwnerId !== db.userId)
        throw new Error('[OWNER_CHANGED] Worker roles account changed');
    };
    const admit = () => { scope.admit(); account(); };
    const deliver = () => { scope.deliver(); account(); };
    admit();
    const check = channel === ORCA_WORKER_ROLES_APPLY ? deliver : admit;
    const identity: WorkerRolesIdentity = {
      kind: request ? 'trusted-window' : 'paired-device',
      owner: scope.owner, connection: scope.connection, sharedTask: false, assertCurrent: check,
    };
    const commands = createWorkerRolesStage5<WorkerRolesIdentity>({
      profileDir: ports.profileDir,
      owner: () => ports.readOwnerStamp(),
      boundaryPending: () => ports.isOwnerBoundaryPending(),
      held: () => ports.held(),
      holdGeneration: () => ports.profileHoldGeneration(),
      captureLease: () => {
        const lease = ports.admission();
        return lease && { profile: lease.profile, assertCurrent() { scope.check(); lease.assertCurrent(); } };
      },
      originalCaller: caller => caller === identity ? identity : null,
      getOrca: () => orca,
      mirror(snapshot, owner) { check(); ports.mirror(snapshot, owner); },
    });
    if (request) request.registerReplyCheck?.(() => current(check));
    else registerReply?.(() => current(check));
    const result = await commands[channel](identity, ...args);
    check();
    return result;
  }

  return {
    native(request: HostIpcHandlerContext, channel: Channel, args: readonly unknown[]) {
      return invoke(channel, args, request);
    },
    async device(args: readonly unknown[], registerReply: (check: () => boolean) => void) {
      const channel = getDeviceLinkInvokeContext()?.channel;
      if (channel !== ORCA_WORKER_ROLES_APPLY && channel !== ORCA_WORKER_ROLES_GET)
        throw new Error('[PERMISSION_DENIED] Worker preference link required');
      return invoke(channel, args, undefined, registerReply);
    },
  };
}
