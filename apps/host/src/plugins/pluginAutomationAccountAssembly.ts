import {
  createPluginAutomationAccounts,
  type PluginAutomationAccountFactory,
  type PluginAutomationAccountPorts,
} from '../../../desktop/src/main/device-link/pluginAutomationHostCore.js';
import { isHostRemoteDaemonOptIn } from '../remote-daemon-bridge.js';
import type { createHostServerApi } from '../server-api.js';

type PluginAutomationFetchOptions = Parameters<PluginAutomationAccountPorts['fetch']>[1];

export interface HostPluginAutomationAccountPorts {
  request: ReturnType<typeof createHostServerApi>;
  endpoint(): string | null | undefined;
  deviceId(): string | null;
  ready(): boolean;
}

export function createHostPluginAutomationAccounts(ports: HostPluginAutomationAccountPorts): PluginAutomationAccountFactory | undefined {
  if (isHostRemoteDaemonOptIn()) return undefined;
  return createPluginAutomationAccounts({
    fetch: <T>(path: string, options: PluginAutomationFetchOptions) => ports.request<T>(path, {
      ...options,
      baseUrl: () => {
        const value = ports.endpoint();
        if (!value) throw new Error('The endpoint manifest does not contain a Device Link relay');
        return value;
      },
      cache: 'no-store',
      redactErrorDetails: true,
    }),
    deviceId: ports.deviceId,
    available: () => !isHostRemoteDaemonOptIn() && ports.ready(),
  });
}
