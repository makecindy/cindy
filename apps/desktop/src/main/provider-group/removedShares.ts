import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId, PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../shared/providerShare.js';

export interface PruneRemovedShareMembersDeps {
  confirmedShareIds(): ReadonlySet<string> | null;
  listGroups(): Record<string, ProviderGroupConfig>;
  writeGroup(providerId: string, config: unknown): Promise<unknown>;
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
    const config = deps.listGroups()[providerId];
    if (!config) continue;
    const gone = goneMembers(config, received);
    if (gone.length === 0) continue;
    const keep = config.members.filter((member) => !gone.includes(member));
    await deps.writeGroup(providerId, keep.length > 0 ? { ...config, members: keep } : null);
    if (deps.ownerKey() !== owner) break;
    await deps.pruneBindings(providerId, keep.length > 0 ? new Set(keep.map((member) => member.key)) : null);
    if (deps.ownerKey() !== owner) break;
    removed.push(...gone.map((member) => member.key));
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
      if (!config) return undefined;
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
