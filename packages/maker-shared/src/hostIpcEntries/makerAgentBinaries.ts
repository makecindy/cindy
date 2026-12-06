/**
 * Registry entries for the Pi kernel the Host installs and runs:
 * - `maker:agent:pi-kernel-install`
 * - `maker:agent:pi-kernel-state`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const PI_KERNEL_STATE: HostIpcSchema = { type: 'json' };

export const MAKER_AGENT_BINARIES_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:agent:pi-kernel-install',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['official', 'upstream'] },
          version: { type: 'string', nonBlank: true, maxLength: 32 },
        },
      },
    ],
    result: PI_KERNEL_STATE,
    // The Host gives the install 180 s (lookup, download, verify, publish) and then reads the
    // state (a bounded version probe). The window waits longer than that, so it never reports
    // a failure for an install the Host still completes; a window that gives up closes the
    // connection, which aborts the install before it publishes.
    timeoutMs: 240_000,
    // A reply lost after the request went out may follow a published install: the window reads
    // RESULT_UNKNOWN and settles it from the Host's saved selection, never a definite failure.
    awaitsAcceptedWork: true,
  },
  {
    channel: 'maker:agent:pi-kernel-state',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'boolean', optional: true }],
    result: PI_KERNEL_STATE,
  },
];
