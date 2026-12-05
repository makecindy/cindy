import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_SESSION_TURN_ACTIVE_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:session:turn-active',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string' }],
    result: {
      type: 'object',
      properties: { inTurn: { type: 'boolean' } },
    },
  },
];
