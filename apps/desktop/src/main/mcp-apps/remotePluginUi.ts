import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
import { remoteStatusAvailable } from './remoteStatus.js';

export function assertRemotePluginTarget(deviceId: string): void {
  if (isScopedPeer(deviceId) || isSharedTaskPeer(deviceId)) throw new Error('MCP_APP_OWNER_ONLY');
  if (!remoteStatusAvailable(deviceId)) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
}
