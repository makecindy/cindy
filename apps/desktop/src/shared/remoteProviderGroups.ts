import type { ProviderView } from '@cindy/model-providers';

import { readProviderGroupSummary, type ProviderGroupConfig } from './providerGroup.js';

export function remoteProviderEntryKey(agentDeviceId: string, providerId: string): string {
  return `${agentDeviceId}\n${providerId}`;
}

export function remoteProviderGroupOf(provider: ProviderView): ProviderGroupConfig | null {
  return readProviderGroupSummary((provider as { group?: unknown }).group, provider.id);
}

export interface RemoteProviderGroupEntry {
  deviceId: string | null;
  providerId: string;
}

export interface RemoteProviderGroups {
  hidden: ReadonlySet<string>;
  groups: ReadonlyMap<string, ProviderGroupConfig>;
  memberOf: ReadonlyMap<string, RemoteProviderGroupEntry>;
}

export interface CollectRemoteProviderGroupsOptions {
  includeDisabledGroups?: boolean;
}

export function collectRemoteProviderGroups(
  catalogs: Iterable<{ deviceId: string; providers: readonly ProviderView[] }>,
  localGroups: Readonly<Record<string, ProviderGroupConfig>> = {},
  options: CollectRemoteProviderGroupsOptions = {},
): RemoteProviderGroups {
  const groups = new Map<string, ProviderGroupConfig>();
  const memberOf = new Map<string, RemoteProviderGroupEntry>();
  const addMembers = (entry: RemoteProviderGroupEntry, config: ProviderGroupConfig) => {
    for (const member of config.members) {
      if (member.kind === 'local' || !member.agentDeviceId) continue;
      const key = remoteProviderEntryKey(member.agentDeviceId, member.providerId);
      if (!memberOf.has(key)) memberOf.set(key, entry);
    }
  };
  for (const { deviceId, providers } of catalogs) {
    for (const provider of providers) {
      const config = remoteProviderGroupOf(provider);
      if (!config) continue;
      if (provider.remoteInvocationEnabled !== true && !options.includeDisabledGroups) continue;
      groups.set(remoteProviderEntryKey(deviceId, provider.id), config);
      addMembers({ deviceId, providerId: provider.id }, config);
    }
  }
  for (const [providerId, config] of Object.entries(localGroups)) addMembers({ deviceId: null, providerId }, config);
  for (const key of groups.keys()) memberOf.delete(key);
  return { hidden: new Set(memberOf.keys()), groups, memberOf };
}

export interface ProviderGroupTaskRoute {
  agentDeviceId: string | null;
  providerId: string;
}

export function providerGroupMemberOfRoute(
  config: ProviderGroupConfig,
  ownerDeviceId: string | null,
  route: ProviderGroupTaskRoute,
  taskDeviceId: string | null,
): ProviderGroupTaskRoute | undefined {
  const atTask = (deviceId: string | null) => (deviceId && deviceId === taskDeviceId ? null : deviceId);
  const routeDeviceId = atTask(route.agentDeviceId);
  for (const member of config.members) {
    const location = member.kind === 'local' ? ownerDeviceId : atTask(member.agentDeviceId);
    if (location === routeDeviceId && member.providerId === route.providerId) {
      return { agentDeviceId: location, providerId: member.providerId };
    }
  }
  return undefined;
}
