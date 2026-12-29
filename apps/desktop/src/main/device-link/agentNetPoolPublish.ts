import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { getDeviceId } from '../authManager.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { agentNetSharingRoute, requestAgentNetSharing, type AgentNetSharingRoute } from './agentNetSharing.js';

const PUBLISH = '/api/device-link/provider-shares/pool/publish';

export interface AgentNetPoolPolicyEntry {
  memberId: string;
  sourceShareId: string;
  sourceMemberId: string;
  models: string[];
  limit: number | null;
  pin: { certificate: import('@cindy/agent-net-protocol').DeviceCertificate; signature: string };
}

export function ownedAgentNetPoolRoute(shareId: string): AgentNetSharingRoute | null {
  const route = agentNetSharingRoute('provider-share', shareId);
  return route?.v === 2 && !route.guest && !route.memberId && !route.retired && route.networkId.startsWith('account:')
    && route.hostDeviceId === getDeviceId() ? route : null;
}

export async function publishAgentNetPoolPolicy(route: AgentNetSharingRoute, entries: AgentNetPoolPolicyEntry[], guard: () => void): Promise<void> {
  const shareId = route.resourceId;
  const check = () => {
    guard();
    const current = ownedAgentNetPoolRoute(shareId);
    if (current?.networkId !== route.networkId || current.server !== route.server || current.rootPublicKey !== route.rootPublicKey)
      throw new ProviderShareScopeChangedError();
  };
  check();
  await requestAgentNetSharing(route, PUBLISH, { method: 'POST', body: { shareId, entries }, isCurrent: () => { check(); return true; } });
  check();
}

export async function disableAgentNetPoolPolicy(shareId: string): Promise<void> {
  const route = ownedAgentNetPoolRoute(shareId);
  if (!route) throw new ProviderShareScopeChangedError();
  await publishAgentNetPoolPolicy(route, [], captureProviderManagementScope());
}
