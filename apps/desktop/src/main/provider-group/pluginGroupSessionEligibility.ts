import { isPluginGroupProviderId, pluginGroupIdentity } from '../../shared/pluginGroupIdentity.js';
import { providerGroupMemberKey, type ProviderGroupConfig } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { isScopedPeer } from '@cindy/device-link';
import type { ProviderGroupBinding } from './bindings.js';

export interface PluginGroupSessionRow {
  agentKind: 'acp';
  providerId: string;
  agentDeviceId: string | null;
  model: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

export function pluginGroupSessionMemberKey(groupProviderId: string, row: PluginGroupSessionRow): string | null {
  if (row.remoteHostId || !isPluginGroupProviderId(groupProviderId)
    || pluginGroupIdentity(row.providerId) !== pluginGroupIdentity(groupProviderId)
    || (row.agentDeviceId && (isScopedPeer(row.agentDeviceId) || isProviderShareAgentDeviceId(row.agentDeviceId)))) return null;
  if (!row.agentDeviceId && row.providerId !== groupProviderId) return null;
  return providerGroupMemberKey(row.agentDeviceId, row.providerId);
}

export function verifiedPluginGroupMember(binding: ProviderGroupBinding | null, config: ProviderGroupConfig | null, row: PluginGroupSessionRow) {
  if (!binding || binding.groupDeviceId || !config) return null;
  const key = pluginGroupSessionMemberKey(binding.providerId, row);
  return key === null ? null : config.members.find(member => member.key === key && member.kind !== 'share') ?? null;
}

export function pluginGroupStartEligible(input: {
  row: PluginGroupSessionRow;
  providerId?: string | null;
  agentDeviceId?: string;
  resumeSessionId?: string;
  existingHistory: boolean;
  excluded: boolean;
}): boolean {
  const { row } = input;
  return !input.excluded && !input.existingHistory && !input.resumeSessionId && !row.sdkSessionId
    && !row.agentDeviceId && !input.agentDeviceId && !row.remoteHostId
    && isPluginGroupProviderId(input.providerId) && input.providerId === row.providerId;
}

export function pluginGroupExcludedSession(input: {
  row: { status: string; source?: string | null; orcaRole?: string | null; orcaRemoteLead?: string | null } | null;
  orcaRole?: string | null;
  ssh: boolean;
  externalApplication: boolean;
  deviceHosted: boolean;
  controlledShare: boolean;
  modelGroup: boolean;
  bot: boolean;
  review: boolean;
  historyRecovery: boolean;
}): boolean {
  return !input.row || input.row.status !== 'active' || input.row.source !== 'desktop'
    || !!input.row.orcaRole || !!input.row.orcaRemoteLead || !!input.orcaRole
    || input.ssh || input.externalApplication || input.deviceHosted || input.controlledShare
    || input.modelGroup || input.bot || input.review || input.historyRecovery;
}
