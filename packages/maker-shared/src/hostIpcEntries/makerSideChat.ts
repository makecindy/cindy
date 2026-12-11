import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_SIDE_CHAT_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:side-chat:list:v1',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true }],
    result: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', nonBlank: true } } } },
  },
];
