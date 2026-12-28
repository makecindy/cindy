import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';

export interface HostRemotePluginUiLink {
  isRemotePluginTargetAvailable(deviceId: string): boolean;
  getRemoteLinkCloseEpoch(deviceId: string): number;
  invokeRemoteWorker(
    peer: string,
    channel: string,
    args: unknown[],
    assertRequestCurrent?: () => void,
    noResultCache?: boolean,
  ): Promise<{ ok: boolean; result?: unknown }>;
}

export interface HostRemotePluginUiPorts {
  link(): HostRemotePluginUiLink | null;
  canUseDeviceLink(): boolean;
  isCurrent(): boolean;
}

export function createHostRemotePluginUi(ports: HostRemotePluginUiPorts) {
  const assertTarget = (deviceId: string): void => {
    if (isScopedPeer(deviceId) || isSharedTaskPeer(deviceId)) throw new Error('MCP_APP_OWNER_ONLY');
    if (!ports.isCurrent() || !ports.canUseDeviceLink()) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    const link = ports.link();
    if (!link || !link.isRemotePluginTargetAvailable(deviceId)) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
  };

  const assertSession = async (deviceId: string, sessionId: string | null): Promise<void> => {
    if (!sessionId?.trim()) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    assertTarget(deviceId);
    const link = ports.link();
    if (!link) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    const epoch = link.getRemoteLinkCloseEpoch(deviceId);
    const preSend = () => {
      assertTarget(deviceId);
      if (ports.link() !== link || epoch !== link.getRemoteLinkCloseEpoch(deviceId))
        throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    };
    preSend();
    const response = await link
      .invokeRemoteWorker(deviceId, 'local-db:sessions:get', [sessionId], preSend, true)
      .catch(() => null);
    preSend();
    const row = response?.ok ? response.result : null;
    if (
      !row || typeof row !== 'object'
      || !('id' in row) || row.id !== sessionId
      || !('remoteHostId' in row) || row.remoteHostId !== null
      || !('status' in row) || (row.status !== 'active' && row.status !== 'archived')
    ) {
      throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    }
  };

  return { assertTarget, assertSession };
}
