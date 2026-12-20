import { isScopedPeer, type PeerAttachment } from '@cindy/device-link';
import type { QueuedPeerAttachmentGrant, QueuedPeerIdentity } from '../maker-ipc/queuedPeerAttachmentAuthorization.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readQueuedPeerAttachmentPolicy } from './settings-store.desktop.js';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import { getDeviceLinkInvokeContext, isMobileControllerInvoke } from './invoke-context';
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

export function captureQueuedPeerIdentity(): QueuedPeerIdentity | undefined {
  const context = getDeviceLinkInvokeContext();
  const db = getCurrentDbClientSnapshot();
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!context || context.sharedTask || !isMobileControllerInvoke() || !context.controllerDeviceId
    || isScopedPeer(context.controllerDeviceId) || !db || !ownerId || isAppSessionBoundaryPending()) return;
  const policy = readQueuedPeerAttachmentPolicy(context.controllerDeviceId);
  if (!policy) return;
  return { ownerId, accountId: db.userId, deviceId: context.controllerDeviceId, ...policy };
}

export function isQueuedPeerIdentityCurrent(identity: QueuedPeerIdentity | undefined): boolean {
  const current = captureQueuedPeerIdentity();
  return !!identity && !!current && identity.ownerId === current.ownerId && identity.accountId === current.accountId
    && identity.deviceId === current.deviceId && identity.controlVersion === current.controlVersion
    && identity.deviceVersion === current.deviceVersion;
}

export function captureQueuedPeerAttachment(ref: PeerAttachment, grant: QueuedPeerAttachmentGrant) {
  const owner = getCurrentDbClientSnapshot();
  const scope = captureDataOwnerBroadcastScope();
  const assertCurrent = () => {
    const policy = readQueuedPeerAttachmentPolicy(grant.deviceId);
    if (!owner || owner !== getCurrentDbClientSnapshot() || owner.userId !== grant.accountId
      || getActiveAppSession().dataOwnerId !== grant.ownerId || isAppSessionBoundaryPending()
      || !isDataOwnerBroadcastScopeCurrent(scope) || isScopedPeer(grant.deviceId)
      || !policy || policy.controlVersion !== grant.controlVersion || policy.deviceVersion !== grant.deviceVersion) {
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
