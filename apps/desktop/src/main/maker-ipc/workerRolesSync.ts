import {
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE,
  parseOrcaWorkerRolesMutation,
  type OrcaWorkerRoles,
  type OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface WorkerRolesSyncDeps<TEvent> {
  isDeviceLinkInvoke: () => boolean;
  assertTrustedSender: (event: TEvent) => void;
  getActiveOwner: () => DataOwnerPushStamp;
  isBoundaryPending: () => boolean;
  getRoles: (owner: DataOwnerPushStamp) => OrcaWorkerRoles | null;
  forwardMutation: (mutation: OrcaWorkerRolesMutation, ownerStamp: DataOwnerPushStamp) => boolean;
}

export function createWorkerRolesHandlers<TEvent>(deps: WorkerRolesSyncDeps<TEvent>): {
  get: (event: TEvent) => OrcaWorkerRoles;
  apply: (event: TEvent, mutation: unknown) => { ok: true };
} {
  const admit = (event: TEvent): DataOwnerPushStamp => {
    if (!deps.isDeviceLinkInvoke()) deps.assertTrustedSender(event);
    if (deps.isBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Worker roles owner is changing');
    return deps.getActiveOwner();
  };
  return {
    get: (event) => {
      const roles = deps.getRoles(admit(event));
      if (!roles) throwIpcError('PRECONDITION_FAILED', 'Worker roles are not ready');
      return roles;
    },
    apply: (event, mutation) => {
      const owner = admit(event);
      let operation: OrcaWorkerRolesMutation;
      try {
        operation = parseOrcaWorkerRolesMutation(mutation);
      } catch {
        throwIpcError('INVALID_PARAMS', 'Invalid worker roles operation');
      }
      if (!deps.forwardMutation(operation, owner))
        throwIpcError('PRECONDITION_FAILED', ORCA_WORKER_PREFS_WINDOW_UNAVAILABLE);
      return { ok: true };
    },
  };
}

export { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET };
