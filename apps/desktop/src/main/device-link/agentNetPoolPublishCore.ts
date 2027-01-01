import { ProviderShareScopeChangedError } from '@cindy/device-link';
import type { SharingRequestOptions } from '@cindy/agent-net';
import type { DeviceCertificate } from '@cindy/agent-net-protocol';
import type { AgentNetSharingRoute } from './agentNetSharing.js';

export const AGENT_NET_POOL_PUBLISH_PATH = '/api/device-link/provider-shares/pool/publish';

export interface AgentNetPoolPolicyEntry {
  memberId: string;
  sourceShareId: string;
  sourceMemberId: string;
  models: string[];
  limit: number | null;
  pin: { certificate: DeviceCertificate; signature: string };
}

export interface AgentNetPoolPublishPorts {
  deviceId(): string | null | undefined;
  route(shareId: string): AgentNetSharingRoute | null;
  request(route: AgentNetSharingRoute, path: string, options: SharingRequestOptions): Promise<unknown>;
  captureScope(): () => void;
}

export function isOwnedAgentNetPoolRoute(
  route: AgentNetSharingRoute | null | undefined,
  deviceId: string | null | undefined,
): route is AgentNetSharingRoute {
  return Boolean(
    route && deviceId && route.v === 2 && !route.guest && !route.memberId && !route.retired
    && route.networkId.startsWith('account:') && route.hostDeviceId === deviceId,
  );
}

export function createAgentNetPoolPublisher(ports: AgentNetPoolPublishPorts) {
  function ownedAgentNetPoolRoute(shareId: string): AgentNetSharingRoute | null {
    const route = ports.route(shareId);
    return isOwnedAgentNetPoolRoute(route, ports.deviceId()) ? route : null;
  }

  async function publishAgentNetPoolPolicy(
    route: AgentNetSharingRoute,
    entries: AgentNetPoolPolicyEntry[],
    guard: () => void,
  ): Promise<void> {
    const shareId = route.resourceId;
    const check = () => {
      guard();
      const current = ownedAgentNetPoolRoute(shareId);
      if (current?.networkId !== route.networkId || current.server !== route.server || current.rootPublicKey !== route.rootPublicKey)
        throw new ProviderShareScopeChangedError();
    };
    check();
    await ports.request(route, AGENT_NET_POOL_PUBLISH_PATH, {
      method: 'POST',
      body: { shareId, entries },
      isCurrent: () => { check(); return true; },
    });
    check();
  }

  async function disableAgentNetPoolPolicy(shareId: string): Promise<void> {
    const guard = ports.captureScope();
    guard();
    const route = ownedAgentNetPoolRoute(shareId);
    if (!route) throw new ProviderShareScopeChangedError();
    await publishAgentNetPoolPolicy(route, [], guard);
  }

  return { ownedAgentNetPoolRoute, publishAgentNetPoolPolicy, disableAgentNetPoolPolicy };
}
