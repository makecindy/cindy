import type { DeviceLinkPeerLinksSnapshot } from '../../shared/deviceLinkIpc.js';

export function peerLinkIsDirect(
  snapshot: Pick<DeviceLinkPeerLinksSnapshot, 'links' | 'agentNetRoutes'>,
  deviceId: string,
): boolean {
  const link = snapshot.links.find((entry) => entry.deviceId === deviceId && entry.open);
  if (link) return link.path === 'direct';
  return snapshot.agentNetRoutes?.find((route) => route.deviceId === deviceId)?.path === 'direct';
}
