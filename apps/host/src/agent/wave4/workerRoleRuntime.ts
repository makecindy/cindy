import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET, type OrcaWorkerRoles } from '@cindy/device-link';
import {
  getWorkerCreationSelection, getWorkerPermissionOverrideMirror, getWorkerRolesMirror, setWorkerCreationPrefsCache,
} from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { OperationAuthority } from '../m10/deviceOperationOrigin.js';
import { createWorkerRolesIdentity } from '../m10/workerRolesIdentity.js';
import type { HostOrca } from '../orca.js';

export type WorkerRoleChannel = typeof ORCA_WORKER_ROLES_GET | typeof ORCA_WORKER_ROLES_APPLY;
type RoleOrca = Pick<HostOrca, 'workerRoles' | 'workerRolesOwnerId'>;

export interface WorkerRoleRuntimePorts extends OperationAuthority {
  orca(): RoleOrca | null;
  held(): boolean;
}

function unavailable(): never {
  throw new Error('[PRECONDITION_FAILED] Worker roles are unavailable for this account');
}

function changed(): never {
  throw new Error('[OWNER_CHANGED] Worker roles account changed');
}

const sameStamp = (left: DataOwnerPushStamp, right: DataOwnerPushStamp) =>
  left.dataOwnerId === right.dataOwnerId && left.ownerGeneration === right.ownerGeneration;

export function createWorkerRoleRuntime(ports: WorkerRoleRuntimePorts) {
  const database = getCurrentDbClientSnapshot();
  const orca = ports.orca();
  const owner = { ...ports.readOwnerStamp() };
  if (!owner.dataOwnerId || ports.isOwnerBoundaryPending() || !database || database.userId !== owner.dataOwnerId ||
      !orca || orca.workerRolesOwnerId !== owner.dataOwnerId) unavailable();
  let retired = false;

  const bound = () => {
    if (retired || getCurrentDbClientSnapshot() !== database || ports.orca() !== orca ||
        ports.isOwnerBoundaryPending() || !sameStamp(ports.readOwnerStamp(), owner)) changed();
  };

  function mirror(snapshot: OrcaWorkerRoles, stamp: DataOwnerPushStamp) {
    bound();
    if (!sameStamp(stamp, owner)) throw new Error('[CONFLICT] Worker roles were committed for another account generation');
    const ours = getWorkerRolesMirror(stamp) !== null || getWorkerCreationSelection(stamp) !== null ||
      getWorkerPermissionOverrideMirror(stamp) !== undefined;
    setWorkerCreationPrefsCache(ours ? { roles: snapshot, ownerStamp: { ...stamp } }
      : { roles: snapshot, ownerStamp: { ...stamp }, selection: null, workerPermissionMode: undefined });
  }

  const identity = createWorkerRolesIdentity({
    ...ports,
    getOrca() {
      try { bound(); } catch { return null; }
      return orca;
    },
    mirror,
  });

  return {
    owner: { ...owner },
    mirror,
    async native(request: HostIpcHandlerContext, channel: WorkerRoleChannel, args: readonly unknown[]) {
      if (channel !== ORCA_WORKER_ROLES_GET && channel !== ORCA_WORKER_ROLES_APPLY) unavailable();
      return identity.native(request, channel, args);
    },
    async device(args: readonly unknown[], registerReply: (check: () => boolean) => void) {
      return identity.device(args, registerReply);
    },
    retire() {
      retired = true;
    },
  };
}
