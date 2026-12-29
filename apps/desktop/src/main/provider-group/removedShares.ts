import { withLocalProviderGroupAccounts, type ProviderGroupConfig } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId, PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../shared/providerShare.js';

export interface PruneRemovedShareMembersDeps {
  confirmedShareIds(): ReadonlySet<string> | null;
  listGroups(): Record<string, ProviderGroupConfig>;
  updateGroup(
    providerId: string,
    updater: (current: ProviderGroupConfig | null) => ProviderGroupConfig | null | undefined,
  ): Promise<ProviderGroupConfig | null>;
  pruneBindings(providerId: string, keep: ReadonlySet<string> | null): Promise<void>;
  ownerKey(): string;
  changed(providerId: string): void;
}

function goneMembers(config: ProviderGroupConfig, received: ReadonlySet<string>) {
  return config.members.filter((member) =>
    member.kind === 'share'
    && member.agentDeviceId !== null
    && isProviderShareAgentDeviceId(member.agentDeviceId)
    && !received.has(member.agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length)));
}

export async function pruneRemovedShareMembers(deps: PruneRemovedShareMembersDeps): Promise<string[]> {
  const owner = deps.ownerKey();
  const received = deps.confirmedShareIds();
  if (!received) return [];
  const removed: string[] = [];
  for (const providerId of Object.keys(deps.listGroups())) {
    if (deps.ownerKey() !== owner) break;
    const listed = deps.listGroups()[providerId];
    if (!listed || goneMembers(listed, received).length === 0) continue;
    let goneKeys: string[] = [];
    let keepKeys: ReadonlySet<string> | null = null;
    await deps.updateGroup(providerId, (config) => {
      goneKeys = [];
      keepKeys = null;
      if (!config || deps.ownerKey() !== owner) return undefined;
      const latestReceived = deps.confirmedShareIds();
      if (!latestReceived) return undefined;
      const gone = goneMembers(config, latestReceived);
      if (gone.length === 0) return undefined;
      const keep = config.members.filter((member) => !gone.includes(member));
      const next = keep.length > 0 ? { ...config, members: keep } : null;
      goneKeys = gone.map((member) => member.key);
      keepKeys = next
        ? new Set(withLocalProviderGroupAccounts(next, providerId).members.map((member) => member.key))
        : null;
      return next;
    });
    if (deps.ownerKey() !== owner) break;
    if (goneKeys.length === 0) continue;
    await deps.pruneBindings(providerId, keepKeys);
    if (deps.ownerKey() !== owner) break;
    removed.push(...goneKeys);
    deps.changed(providerId);
  }
  return removed;
}

export interface RecordShareHostsDeps {
  shareHosts(): ReadonlyMap<string, string>;
  listGroups(): Record<string, ProviderGroupConfig>;
  updateGroup(
    providerId: string,
    updater: (current: ProviderGroupConfig | null) => ProviderGroupConfig | null | undefined,
  ): Promise<ProviderGroupConfig | null>;
  ownerKey(): string;
  changed(providerId: string): void;
}

export async function recordShareHosts(deps: RecordShareHostsDeps): Promise<string[]> {
  const owner = deps.ownerKey();
  const hosts = deps.shareHosts();
  if (hosts.size === 0) return [];
  const updated: string[] = [];
  for (const providerId of Object.keys(deps.listGroups())) {
    if (deps.ownerKey() !== owner) break;
    const listed = deps.listGroups()[providerId];
    if (!listed || !listed.members.some((member) => {
      if (member.kind !== 'share' || member.agentDeviceId === null || !isProviderShareAgentDeviceId(member.agentDeviceId)) {
        return false;
      }
      const host = hosts.get(member.agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length));
      return host !== undefined && host !== member.hostDeviceId;
    })) continue;
    let changed = false;
    const written = await deps.updateGroup(providerId, (config) => {
      changed = false;
      if (!config || deps.ownerKey() !== owner) return undefined;
      let dirty = false;
      const members = config.members.map((member) => {
        if (member.kind !== 'share' || member.agentDeviceId === null || !isProviderShareAgentDeviceId(member.agentDeviceId)) {
          return member;
        }
        const host = hosts.get(member.agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length));
        if (!host || host === member.hostDeviceId) return member;
        dirty = true;
        return { ...member, hostDeviceId: host };
      });
      if (!dirty) return undefined;
      changed = true;
      return { ...config, members };
    });
    if (deps.ownerKey() !== owner) break;
    if (!changed || !written) continue;
    updated.push(providerId);
    deps.changed(providerId);
  }
  return updated;
}
