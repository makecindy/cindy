import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { broadcast } from '../device-link/windowBroadcast.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { PROVIDER_SHARE_IPC } from '../../shared/providerShare.js';

export interface M7ProviderShareWindowPorts {
  readonly broadcast: (channel: string, payload: unknown) => void;
  readonly currentOwner: () => DataOwnerPushStamp | null;
}

export const m7ProviderShareWindowPorts: M7ProviderShareWindowPorts = {
  broadcast,
  currentOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
};

export function createM7ProviderShareWindow(ports: M7ProviderShareWindowPorts = m7ProviderShareWindowPorts) {
  return {
    receivedNotesChanged(owner: unknown): boolean {
      if (!isDataOwnerPushStamp(owner) || !owner.dataOwnerId) return false;
      const current = ports.currentOwner();
      if (!current || current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) return false;
      ports.broadcast(PROVIDER_SHARE_IPC.NOTES_CHANGED, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
      return true;
    },
  };
}
