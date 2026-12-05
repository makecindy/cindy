/**
 * Registry entries for runtime route & API-key presence reads:
 * - `maker:api-key:present`
 * - `maker:claude-session-route:get`
 * Sorted by channel name.
 */

import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_RUNTIME_ROUTES_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:api-key:present',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        present: { type: 'boolean' },
      },
    },
  },
  {
    channel: 'maker:claude-session-route:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 256 }],
    result: { type: 'string', enum: ['gateway', 'subscription'], nullable: true },
  },
];
