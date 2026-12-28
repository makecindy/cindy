import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
import { getAppCapabilities } from '../appCapabilities.js';
import { getRemoteLinkCloseEpoch, remoteInvoke } from '../device-link/index.js';
import { remoteStatusAvailable } from './remoteStatus.js';

export function assertRemotePluginTarget(deviceId: string): void {
  if (isScopedPeer(deviceId) || isSharedTaskPeer(deviceId)) throw new Error('MCP_APP_OWNER_ONLY');
  if (!remoteStatusAvailable(deviceId)) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
}

export async function assertRemotePluginSession(deviceId: string, sessionId: string | null): Promise<void> {
  if (!sessionId?.trim()) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
  const epoch = getRemoteLinkCloseEpoch(deviceId);
  const preSend = () => {
    assertRemotePluginTarget(deviceId);
    if (!getAppCapabilities().canUseDeviceLink || epoch !== getRemoteLinkCloseEpoch(deviceId))
      throw new Error('MCP_APP_SESSION_UNAVAILABLE');
  };
  preSend();
  const response = await remoteInvoke(deviceId, 'local-db:sessions:get', [sessionId], { preSend, noResultCache: true })
    .catch(() => null);
  preSend();
  const row = response?.ok ? response.result : null;
  if (!row || typeof row !== 'object' || !('id' in row) || row.id !== sessionId ||
      !('remoteHostId' in row) || row.remoteHostId !== null ||
      !('status' in row) || (row.status !== 'active' && row.status !== 'archived'))
    throw new Error('MCP_APP_SESSION_UNAVAILABLE');
}
