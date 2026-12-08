import { parseOrcaWorkerRoles, type OrcaWorkerRoles } from '@cindy/device-link';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import {
  normalizeWorkerCreationSelection,
  type WorkerCreationSelection,
} from '../../shared/workerCreationSelection.js';
import {
  isOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

interface WorkerCreationPrefsSyncDeps<TEvent> {
  isTrustedSender: (event: TEvent) => boolean;
  getActiveOwner?: () => DataOwnerPushStamp;
  isBoundaryPending?: () => boolean;
  setSelection?: (
    selection: WorkerCreationSelection | null,
    ownerStamp: DataOwnerPushStamp,
    roles: OrcaWorkerRoles | null,
  ) => void;
  onMirrored?: (event: TEvent, mode: OrcaWorkerPermissionMode | null, resetRequestId: unknown) => void;
  setWorkerPermissionMode: (mode: OrcaWorkerPermissionMode | null) => void;
}

export function createWorkerCreationPrefsSyncHandler<TEvent>(
  deps: WorkerCreationPrefsSyncDeps<TEvent>,
): (event: TEvent, payload: unknown) => void {
  return (event, payload) => {
    if (!deps.isTrustedSender(event)) return;
    if (!payload || typeof payload !== 'object') return;
    const mode = (payload as { workerPermissionMode?: unknown }).workerPermissionMode;
    if (mode !== null && !isOrcaWorkerPermissionMode(mode)) return;
    if (!deps.getActiveOwner) {
      deps.setWorkerPermissionMode(mode);
      return;
    }
    const p = payload as { ownerStamp?: unknown; selection?: unknown; roles?: unknown; resetRequestId?: unknown };
    const owner = deps.getActiveOwner?.();
    if (
      !owner ||
      deps.isBoundaryPending?.() ||
      !isDataOwnerPushStamp(p.ownerStamp) ||
      p.ownerStamp.dataOwnerId !== owner.dataOwnerId ||
      p.ownerStamp.ownerGeneration !== owner.ownerGeneration
    )
      return;
    deps.setWorkerPermissionMode(mode);
    let roles: OrcaWorkerRoles | null = null;
    try {
      roles = p.roles === undefined || p.roles === null ? null : parseOrcaWorkerRoles(p.roles);
    } catch {
    }
    deps.setSelection?.(normalizeWorkerCreationSelection(p.selection), owner, roles);
    deps.onMirrored?.(event, mode, p.resetRequestId);
  };
}
