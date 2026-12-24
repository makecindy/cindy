import type { PeerAttachment } from '@cindy/device-link';
import { ownerScopedUserDataPath } from '../appSessionState';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import { getDeviceLinkInvokeContext } from './invoke-context';
import { createPeerAttachmentStore } from './peerAttachmentStoreCore';

const inbox = createPeerAttachmentStore(() => {
  const owner = captureDataOwnerBroadcastScope();
  return {
    root: ownerScopedUserDataPath('peer-attachment-inbox'),
    current: () => isDataOwnerBroadcastScopeCurrent(owner),
  };
});

export const { handlePeerAttachment, takePeerAttachment, discardPeerAttachment } = inbox;

export function copyPeerAttachment(ref: PeerAttachment, destination: string, peerDeviceId?: string) {
  return inbox.copyPeerAttachment(ref, destination, peerDeviceId ?? getDeviceLinkInvokeContext()?.controllerDeviceId);
}
