import { readProviderShareGroupSize } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';

import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { RemoteAgentCatalog } from './remoteAgentCatalogs';

export interface MobileProviderGroupEntry {
  deviceId: string | null;
  providerId: string;
}

export interface MobileProviderGroups {
  hidden: ReadonlySet<string>;
  sizes: ReadonlyMap<string, number>;
  memberOf: ReadonlyMap<string, MobileProviderGroupEntry>;
}

const MAX_SUMMARY_MEMBERS = 512;

export function providerGroupEntryKey(deviceId: string | null, providerId: string): string {
  return JSON.stringify([deviceId, providerId]);
}

interface SummaryMember {
  agentDeviceId: string | null;
  providerId: string;
  computer: string;
}

function isHostDeviceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function readSummaryMembers(provider: ProviderView): SummaryMember[] | null {
  const group = (provider as { group?: unknown }).group;
  if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
  const raw = (group as { members?: unknown }).members;
  if (!Array.isArray(raw)) return null;
  const members: SummaryMember[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, MAX_SUMMARY_MEMBERS)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { kind, agentDeviceId, providerId, hostDeviceId } = entry as Record<string, unknown>;
    let member: SummaryMember | null = null;
    if (kind === 'local') member = { agentDeviceId: null, providerId: provider.id, computer: 'local' };
    else if (
      (kind === 'device' || kind === 'share')
      && typeof agentDeviceId === 'string' && agentDeviceId.length > 0 && agentDeviceId.length <= 160
      && (kind === 'share') === isProviderShareAgentDeviceId(agentDeviceId)
      && typeof providerId === 'string' && providerId.length > 0 && providerId.length <= 128
    ) {
      const host = kind === 'share' && isHostDeviceId(hostDeviceId)
        ? `share-host:${hostDeviceId}`
        : null;
      member = { agentDeviceId, providerId, computer: host ?? `${kind}:${agentDeviceId}` };
    }
    if (!member) continue;
    const key = providerGroupEntryKey(member.agentDeviceId, member.providerId);
    if (seen.has(key)) continue;
    seen.add(key);
    members.push(member);
  }
  return members.length > 0 ? members : null;
}

export function collectMobileProviderGroups(input: {
  hostDeviceId: string;
  hostProviders: readonly ProviderView[];
  catalogs: readonly Pick<RemoteAgentCatalog, 'deviceId' | 'providers' | 'offline'>[];
}): MobileProviderGroups {
  const sizes = new Map<string, number>();
  const groupKeys = new Set<string>();
  const memberOf = new Map<string, MobileProviderGroupEntry>();
  const addGroup = (deviceId: string | null, provider: ProviderView) => {
    if (provider.remoteInvocationEnabled !== true) return;
    if (!provider.connected || provider.suspended || provider.removed) return;
    const key = providerGroupEntryKey(deviceId, provider.id);
    const members = readSummaryMembers(provider);
    if (!members) {
      const shared = deviceId && isProviderShareAgentDeviceId(deviceId) ? readProviderShareGroupSize(provider) : null;
      if (shared !== null) sizes.set(key, shared);
      return;
    }
    sizes.set(key, new Set(members.map((member) => member.computer)).size);
    groupKeys.add(key);
    for (const member of members) {
      if (member.agentDeviceId === null || member.agentDeviceId === input.hostDeviceId) continue;
      const memberKey = providerGroupEntryKey(member.agentDeviceId, member.providerId);
      if (!memberOf.has(memberKey)) memberOf.set(memberKey, { deviceId, providerId: provider.id });
    }
  };
  for (const provider of input.hostProviders) addGroup(null, provider);
  for (const catalog of input.catalogs) {
    if (catalog.offline === true) continue;
    for (const provider of catalog.providers) addGroup(catalog.deviceId, provider);
  }
  for (const key of groupKeys) memberOf.delete(key);
  return { hidden: new Set(memberOf.keys()), sizes, memberOf };
}

const DEVICE_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const PROVIDER_ID = /^[a-zA-Z0-9._-]{1,128}$/;

export function parseSessionProviderGroup(raw: unknown, hostDeviceId: string): MobileProviderGroupEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const group = (raw as { group?: unknown }).group;
  if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
  const { groupDeviceId = null, providerId } = group as { groupDeviceId?: unknown; providerId?: unknown };
  if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) return null;
  if (groupDeviceId === null || groupDeviceId === hostDeviceId) return { deviceId: null, providerId };
  if (typeof groupDeviceId !== 'string' || !DEVICE_ID.test(groupDeviceId)) return null;
  return { deviceId: groupDeviceId, providerId };
}
