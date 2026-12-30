import {
  createPluginAutomationAccounts,
  type PluginAutomationAccountFactory,
  type PluginAutomationAccountPorts,
} from '../../../desktop/src/main/device-link/pluginAutomationHostCore.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { isHostRemoteDaemonOptIn } from '../remote-daemon-bridge.js';
import type { createHostServerApi } from '../server-api.js';

type PluginAutomationFetchOptions = Parameters<PluginAutomationAccountPorts['fetch']>[1];

export interface HostPluginAutomationAccountState {
  realm: string | null;
  authenticated: boolean;
  closed: boolean;
  identityReady: boolean;
  deviceId: string | null;
}

export interface HostPluginAutomationAccountPorts {
  request: ReturnType<typeof createHostServerApi>;
  state(): HostPluginAutomationAccountState;
}

export function createHostPluginAutomationAccounts({ request, state }: HostPluginAutomationAccountPorts): PluginAutomationAccountFactory | undefined {
  if (isHostRemoteDaemonOptIn()) return undefined;
  const deviceLinkBaseUrl = () => {
    const value = readAuthEndpoints((state().realm ?? resolveHostRegion()) as 'cn' | 'global').deviceLinkApiBaseUrl;
    if (!value) throw new Error('The endpoint manifest does not contain a Device Link relay');
    return value;
  };
  return createPluginAutomationAccounts({
    fetch: <T>(path: string, options: PluginAutomationFetchOptions) => request<T>(path, {
      ...options,
      baseUrl: deviceLinkBaseUrl,
      cache: 'no-store',
      redactErrorDetails: true,
    }),
    deviceId: () => {
      const current = state();
      return current.identityReady ? current.deviceId : null;
    },
    available: () => {
      const current = state();
      return !isHostRemoteDaemonOptIn() && current.identityReady && current.authenticated && !current.closed;
    },
  });
}
