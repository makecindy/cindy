/**
 * Registry entries for the local Agent browser settings channels:
 * - `maker:browser:open-for-login`
 * - `maker:browser:status`
 * Sorted by channel name.
 */

import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_BROWSER_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:browser:open-for-login',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    timeoutMs: 60_000,
    params: [],
    result: {
      type: 'object',
      properties: {
        launched: { type: 'boolean', literal: true },
      },
    },
  },
  {
    channel: 'maker:browser:status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        detected: { type: 'boolean' },
        browserKind: { type: 'string', nullable: true },
        executablePath: { type: 'string', nullable: true },
        snapPackaged: { type: 'boolean', optional: true },
      },
    },
  },
];
