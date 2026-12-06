/**
 * Registry entries for the provider catalogue the Host already holds:
 * - `maker:provider:local-cli-scan`
 * - `maker:provider:presets`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const flag = { type: 'boolean' } as const;
const detection: HostIpcSchema = {
  type: 'object',
  properties: {
    cli: { type: 'string', enum: ['claude-cli', 'codex-cli'] },
    providerId: { type: 'string' },
    installed: flag,
    loggedIn: flag,
    sharedWithCindy: flag,
  },
};

export const PROVIDER_CATALOG_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:provider:local-cli-scan',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'object', properties: { detections: { type: 'array', items: detection } } },
  },
  {
    channel: 'maker:provider:presets',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        presets: { type: 'array', items: { type: 'json' } },
        modelRegistry: { type: 'json', optional: true },
      },
    },
  },
];
