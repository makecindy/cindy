import type { ProviderView } from '@cindy/model-providers/registry';

import { isProviderShareAgentDeviceId } from './remoteAgentCatalogs';

export type SessionUsageAccount =
  | { kind: 'host' }
  | { kind: 'device'; deviceId: string }
  | { kind: 'unreadable' };

export function resolveSessionUsageAccount(input: {
  agentDeviceId: string | null;
  providerId: string | null | undefined;
  sharedTaskGuest: boolean;
  remoteHostId?: string | null;
}): SessionUsageAccount {
  const agent = input.agentDeviceId;
  if (!agent || input.remoteHostId?.trim()) return { kind: 'host' };
  if (isProviderShareAgentDeviceId(agent) || input.sharedTaskGuest || !input.providerId?.trim()) {
    return { kind: 'unreadable' };
  }
  return { kind: 'device', deviceId: agent };
}

export function formatProviderAccountLabel(
  provider: Pick<ProviderView, 'name' | 'openAiAccount' | 'subscriptionAccount'> | undefined,
): string | undefined {
  const identity = provider?.openAiAccount?.identity?.trim()
    || provider?.subscriptionAccount?.identity?.trim();
  const name = provider?.name?.trim();
  return name && identity && !name.includes(identity) ? `${name} · ${identity}` : name;
}
