/**
 * Registry entries for the provider catalogue the Host already holds:
 * - `maker:provider:local-cli-scan`
 * - `maker:provider:presets`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const CATALOG_RESULT: HostIpcSchema = { type: 'json' };

export const PROVIDER_CATALOG_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:provider:local-cli-scan',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: CATALOG_RESULT,
  },
  {
    channel: 'maker:provider:presets',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: CATALOG_RESULT,
  },
];
