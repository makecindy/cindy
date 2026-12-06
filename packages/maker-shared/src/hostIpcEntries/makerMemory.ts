/**
 * Registry entry for the Host Maker memory runtime read:
 * - `maker:memory:get`
 *
 * Reads the executing Host's per-agent memory status (enabled + optional usage
 * metadata). Memory settings are a separate contract and stay with the window in
 * this batch.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const MEMORY_STATS: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    entryCount: { type: 'number', integer: true, optional: true },
    sizeBytes: { type: 'number', integer: true, optional: true },
    storagePath: { type: 'string', maxLength: 4096, optional: true },
  },
};

export const MAKER_MEMORY_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:memory:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', enum: ['claude-code', 'codex', 'pi'] }],
    result: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        source: { type: 'string', enum: ['agent-default', 'host-runtime', 'user-config'] },
        stats: MEMORY_STATS,
      },
    },
  },
];
