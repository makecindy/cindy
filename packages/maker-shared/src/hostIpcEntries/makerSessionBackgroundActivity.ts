import type { HostIpcEntry } from '../hostIpcRegistry.js';

/** Claude session post-turn background activity and background command work snapshots. Sorted by channel. */
export const MAKER_SESSION_BACKGROUND_ACTIVITY_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:session-background-activity',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string' }],
    result: {
      type: 'object',
      properties: {
        active: { type: 'boolean' },
      },
    },
  },
  {
    channel: 'maker:session-background-activity:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    channel: 'maker:session-background-work:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
];
