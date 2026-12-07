import type { Envelope, LinkClosePayload } from '@cindy/device-link';

type DeviceScopedState = Pick<Map<string, unknown>, 'delete'>;
type DeviceTopicAckState = Pick<Map<string, Set<string>>, 'delete' | 'get'>;

export function invalidatePeerLinkState(
  deviceId: string,
  openLinks: DeviceScopedState,
  remoteTopicAcks: DeviceTopicAckState,
  onTopicsInterrupted: (topics: readonly string[]) => void,
): void {
  openLinks.delete(deviceId);
  const topics = remoteTopicAcks.get(deviceId);
  remoteTopicAcks.delete(deviceId);
  if (topics && topics.size > 0) onTopicsInterrupted([...topics]);
}

export function updateRehydrateSuppressionOnLinkClose(
  suppressed: Set<string>,
  deviceId: string,
  reason: string | undefined,
): void {
  if (reason === 'transport-timeout') suppressed.delete(deviceId);
  else suppressed.add(deviceId);
}

export function liftRehydrateSuppressionForNewConnection(
  suppressed: Set<string>,
  belongsToConnection: (deviceId: string) => boolean = () => true,
): void {
  for (const deviceId of suppressed) {
    if (belongsToConnection(deviceId)) suppressed.delete(deviceId);
  }
}

export function liftRehydrateSuppressionOnExplicitOpen(
  suppressed: Set<string>,
  deviceId: string,
): void {
  suppressed.delete(deviceId);
}

export function handlePeerLinkCloseFrame(
  env: Envelope,
  onLinkClosed: (deviceId: string, reason?: string) => void,
): boolean {
  if (env.kind !== 'link-close' || !env.src) return false;
  const reason = (env.payload as LinkClosePayload | undefined)?.reason;
  onLinkClosed(env.src, typeof reason === 'string' ? reason : undefined);
  return true;
}
