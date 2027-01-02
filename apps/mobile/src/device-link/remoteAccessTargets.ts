import { parseSharedTaskPeer } from '@cindy/device-link';
import { endRemoteAccess, noteRemoteFailureTargets } from '@cindy/maker-shared/remote-access-scope';

const CURRENT_RELAY_TARGET = 'current-relay';
const sharedTaskTarget = (sharedTaskId: string): string => `shared-task:${sharedTaskId}`;

export function endSharedTaskAccess(sharedTaskId: string): void {
  endRemoteAccess(sharedTaskTarget(sharedTaskId));
}

export function endRevokedDeviceAccess(deviceId: string): void {
  endRemoteAccess(deviceId);
  const peer = parseSharedTaskPeer(deviceId);
  if (peer?.role === 'host') endSharedTaskAccess(peer.sharedTaskId);
}

export function endCurrentRelayAccess(): void {
  endRemoteAccess(CURRENT_RELAY_TARGET);
}

export function noteDeviceRequestFailure(deviceId: string, error: unknown): void {
  const peer = parseSharedTaskPeer(deviceId);
  noteRemoteFailureTargets(error, peer ? [deviceId, sharedTaskTarget(peer.sharedTaskId)] : [deviceId, CURRENT_RELAY_TARGET]);
}

export function noteAccountRequestFailure(error: unknown, sharedTaskId?: string): void {
  noteRemoteFailureTargets(error, [sharedTaskId ? sharedTaskTarget(sharedTaskId) : CURRENT_RELAY_TARGET]);
}

export async function withDeviceRequestFailure<T>(deviceId: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    noteDeviceRequestFailure(deviceId, error);
    throw error;
  }
}
