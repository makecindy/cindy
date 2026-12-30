import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const PROVIDER_GROUP_HOST_COMMAND = 'provider-group:command';

export const PROVIDER_GROUP_HOST_READ_ACTIONS = [
  'list', 'session-group', 'rebalance-suggestion', 'account-list', 'account-detail', 'get', 'candidates', 'remote-view',
] as const;

export const PROVIDER_GROUP_IPC_ENTRIES = [{
  channel: PROVIDER_GROUP_HOST_COMMAND,
  audience: ['local'], nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer',
  access: 'write', readActions: PROVIDER_GROUP_HOST_READ_ACTIONS, contractVersion: 1,
  params: [{ type: 'json' }],
  result: { type: 'json' },
}] as const satisfies readonly HostIpcEntry[];
