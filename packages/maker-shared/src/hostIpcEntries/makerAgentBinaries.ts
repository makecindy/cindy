/**
 * Registry entries for the Pi kernel the Host installs and runs:
 * - `maker:agent:pi-kernel-install`
 * - `maker:agent:pi-kernel-state`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const source = { ...text, enum: ['official', 'upstream'] } as const;
const releaseCheck: HostIpcSchema = {
  type: 'object',
  properties: {
    release: {
      type: 'object', nullable: true,
      properties: {
        version: text,
        size: { ...number, optional: true },
        publishedAt: { ...text, optional: true },
        releaseUrl: { ...text, optional: true },
      },
    },
    checkedAt: { ...number, nullable: true },
    error: flag,
  },
};
const PI_KERNEL_STATE: HostIpcSchema = {
  type: 'object',
  properties: {
    currentVersion: { ...text, nullable: true },
    selectedVersion: { ...text, optional: true },
    nextVersion: { ...text, optional: true },
    error: { ...text, enum: ['selection-invalid'], optional: true },
    restartRequired: flag,
    official: releaseCheck,
    upstream: releaseCheck,
    operation: {
      type: 'object', nullable: true,
      properties: {
        source,
        phase: { ...text, enum: ['lookup', 'download', 'verify', 'activate'] },
        download: {
          type: 'object', optional: true,
          properties: {
            phase: { ...text, enum: ['preparing', 'queued', 'downloading', 'retrying', 'verifying', 'installing', 'paused', 'completed', 'failed', 'cancelled'] },
            loaded: number,
            total: { ...number, nullable: true },
            percent: { ...number, nullable: true },
            speedBps: number,
            etaSeconds: { ...number, nullable: true },
            attempt: { ...number, optional: true },
            retryReason: { ...text, enum: ['slow', 'network', 'timeout', 'server'], optional: true },
          },
        },
      },
    },
  },
};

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
          source,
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
