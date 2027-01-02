import { connectedProvidersForAgent } from '@cindy/model-providers/registry';
import type { ProviderView } from '@cindy/model-providers/registry';

import { i18n } from '@/i18n';
import { fetchDeviceProvidersFresh, getCachedDeviceProviders, type DeviceProvidersFetcher } from '@/device-link/deviceProvidersCache';

export type AgentAuthGateVerdict = 'ready' | 'unauthenticated' | 'unknown';

export interface AgentAuthGateInput {
  providers: ProviderView[];
  loading: boolean;
  error: string | null;
  agentKind: 'claude-code' | 'codex' | 'pi';
  existingSessionRoute?: boolean;
}

export function agentAuthGateVerdict(input: AgentAuthGateInput): AgentAuthGateVerdict {
  if (input.loading || input.error !== null || input.providers.length === 0) return 'unknown';
  return connectedProvidersForAgent(input.providers, input.agentKind, {
    includeSuspended: input.existingSessionRoute === true,
  }).length > 0
    ? 'ready'
    : 'unauthenticated';
}

export async function confirmNewSessionAgentAuth(
  deviceId: string,
  agentKind: AgentAuthGateInput['agentKind'],
  read: DeviceProvidersFetcher,
) {
  const fresh = await fetchDeviceProvidersFresh(deviceId, read, { background: false }).catch(() => null);
  if (!fresh || getCachedDeviceProviders(deviceId) !== fresh) return { unauthenticated: false, fresh: null };
  return {
    unauthenticated: agentAuthGateVerdict({ providers: fresh.providers, agentKind, loading: false, error: null }) === 'unauthenticated',
    fresh,
  };
}

export function agentAuthGateHint(agentKind: 'claude-code' | 'codex' | 'pi'): string {
  const label = agentKind === 'claude-code' ? 'Claude' : agentKind === 'pi' ? 'Pi' : 'Codex';
  return i18n.t('session.row.authGateHint', { agent: label });
}
