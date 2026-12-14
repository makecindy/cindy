import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_PROVIDER_AUTH_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:claude-oauth:status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'object', properties: { authorized: { type: 'boolean' } } },
  },
];
