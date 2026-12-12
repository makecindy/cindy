import { isSharedTaskPeer } from '@cindy/device-link';

export function isOwnUserBubble(
  message: { sharedAuthorName?: string; sharedAuthorAccountId?: string },
  viewer: { accountId?: string | null; remoteDeviceId?: string },
): boolean {
  if (message.sharedAuthorName || message.sharedAuthorAccountId) {
    return !!viewer.accountId && message.sharedAuthorAccountId === viewer.accountId;
  }
  return !isSharedTaskPeer(viewer.remoteDeviceId);
}
