import { isScopedPeer, type PeerAttachment } from '@cindy/device-link';
import type { QueuedPeerAttachmentGrant } from '../maker-ipc/queuedPeerAttachmentAuthorization.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { effectiveControllerRevocationVersion } from './settings-store.js';
import path from 'node:path';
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

export function copyPeerAttachment(ref: PeerAttachment, destination: string) {
  return inbox.copyPeerAttachment(ref, destination, getDeviceLinkInvokeContext()?.controllerDeviceId);
}

export function captureQueuedPeerAttachment(ref: PeerAttachment, grant: QueuedPeerAttachmentGrant) {
  const owner = getCurrentDbClientSnapshot();
  const scope = captureDataOwnerBroadcastScope();
  const assertCurrent = () => {
    const settings = readDeviceLinkSettings(true);
    if (!owner || owner !== getCurrentDbClientSnapshot() || owner.userId !== grant.accountId
      || getActiveAppSession().dataOwnerId !== grant.ownerId || isAppSessionBoundaryPending()
      || !isDataOwnerBroadcastScopeCurrent(scope) || isScopedPeer(grant.deviceId)
      || !settings.remoteControlEnabled || settings.revokedControllers.includes(grant.deviceId)
      || (settings.remoteControlRevocationVersion ?? 0) !== grant.controlVersion
      || effectiveControllerRevocationVersion(settings, grant.deviceId) !== grant.deviceVersion) {
      throw new Error('FILE_PEER_DENIED');
    }
  };
  assertCurrent();
  return {
    assertCurrent,
    async copy(destination: string) {
      assertCurrent();
      await inbox.copyPeerAttachment(ref, destination, grant.deviceId, {
        root: path.dirname(destination), assertCurrent, assertDeliveryCurrent: assertCurrent,
      });
      assertCurrent();
    },
  };
}
