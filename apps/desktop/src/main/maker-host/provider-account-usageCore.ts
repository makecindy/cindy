import { createHash } from 'node:crypto';
import type { AgentKind, Provider } from '@cindy/model-providers';
import { BAILIAN_PERSONAL_DASHBOARD, isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, type ProviderAccountUsageRequest, type ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';

export type BailianPersonalUsageAdapter = {
  read(owner: string, force: boolean, providerId: string): Promise<ProviderAccountUsageResult>;
  connect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
  disconnect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
};

interface BailianPersonalAccountPorts {
  readProvider(id: string): Provider | undefined;
  readKey(id: string, agent: AgentKind): string | null;
  readOwner(): { dataOwnerId: string | null; generation: number };
  getAdapter(): BailianPersonalUsageAdapter | undefined;
}

export function hasBailianPersonalUsageRoute(provider: Provider | undefined, agent?: AgentKind): boolean {
  return provider?.source === 'user' && provider.auth.method === 'apiKey' &&
    (agent ? [provider.routing[agent]] : Object.values(provider.routing)).some(isBailianPersonalUsageRoute);
}

export function createBailianPersonalAccountUsage(ports: BailianPersonalAccountPorts) {
  function connectionStamp(providerId: string): string | undefined {
    const provider = ports.readProvider(providerId);
    if (provider?.source !== 'user' || provider.auth.method !== 'apiKey') return undefined;
    const routes = PROVIDER_ACCOUNT_USAGE_AGENTS.flatMap(agent => {
      const route = provider.routing[agent];
      return route && isBailianPersonalUsageRoute(route)
        ? [[agent, route.upstream, ports.readKey(providerId, agent)]] : [];
    });
    return routes.length ? createHash('sha256').update(JSON.stringify(routes)).digest('hex') : undefined;
  }

  async function read(request: ProviderAccountUsageRequest, action?: 'connect' | 'disconnect'): Promise<ProviderAccountUsageResult> {
    const owner = ports.readOwner();
    const { providerId, agent } = request;
    const adapter = ports.getAdapter();
    if (!owner.dataOwnerId || !hasBailianPersonalUsageRoute(ports.readProvider(providerId), agent) || !adapter) {
      return { status: 'unsupported' };
    }
    const scope = JSON.stringify(owner);
    const stamp = connectionStamp(providerId);
    const result = action ? await adapter[action](scope, providerId) : await adapter.read(scope, request.forceRefresh === true, providerId);
    if (scope !== JSON.stringify(ports.readOwner()) || !hasBailianPersonalUsageRoute(ports.readProvider(providerId), agent)) {
      return { status: 'unsupported' };
    }
    if (stamp !== connectionStamp(providerId)) return { status: 'unavailable', error: 'no-credentials' };
    return { ...result, dashboardUrl: BAILIAN_PERSONAL_DASHBOARD };
  }

  return { connectionStamp, read };
}

export async function withBailianQuotaInvalidation(
  action: 'connect' | 'confirm' | 'disconnect',
  providerId: string,
  connectionStamp: (providerId: string) => string | undefined,
  mutate: () => Promise<ProviderAccountUsageResult>,
  invalidate?: () => void,
): Promise<ProviderAccountUsageResult> {
  const mutation = mutate();
  const invalidateEarly = invalidate && action === 'disconnect' && connectionStamp(providerId) !== undefined;
  if (invalidateEarly) invalidate();
  const result = await mutation;
  if (!invalidateEarly && result.status !== 'unsupported') invalidate?.();
  return result;
}
