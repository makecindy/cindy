import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../utils/ipcValidate.js';
import { recordClientDirectorySelection, takeClientDirectorySelections } from './writableDirectoryPickerGrant.js';

export interface ClientPickerWindow {
  document: { id: string; signal: AbortSignal } | undefined;
  owner: HostIpcOwnerStamp;
  instance: string | null | undefined;
  boundaryPending: boolean;
}

export interface ClientWritablePick {
  readonly document: string;
  readonly signal: AbortSignal;
  readonly owner: HostIpcOwnerStamp;
  readonly instance: string;
  readonly sessionId: string;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Window, account or Host changed while choosing a directory');
}

export function captureClientWritablePick(window: ClientPickerWindow, sessionId: string): ClientWritablePick {
  const { document, owner, instance } = window;
  if (!document || document.signal.aborted || window.boundaryPending || !owner.dataOwnerId || !instance || !sessionId) expired();
  return Object.freeze({ document: document.id, signal: document.signal, instance, sessionId,
    owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration } });
}

export async function recordClientWritablePick(pick: ClientWritablePick, directory: string, current: () => ClientPickerWindow) {
  const check = () => {
    const now = current();
    if (pick.signal.aborted || now.boundaryPending || now.document?.id !== pick.document || now.document.signal !== pick.signal ||
        now.instance !== pick.instance || !matchesHostIpcOwnerStamp(pick.owner, now.owner)) expired();
  };
  check();
  const scope = { instance: pick.instance, document: pick.document, sessionId: pick.sessionId, owner: pick.owner };
  const path = await recordClientDirectorySelection(scope, pick.signal, directory);
  try {
    check();
  } catch (error) {
    if (!pick.signal.aborted) takeClientDirectorySelections(scope, pick.signal, [path]);
    throw error;
  }
  return path;
}
