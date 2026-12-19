import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const count = { type: 'number', integer: true } as const;
const items = { type: 'array', items: { type: 'json' } } as const satisfies HostIpcSchema;

export const SESSION_HISTORY_OPS_IPC = [
  {
    ...native,
    channel: 'maker:cross-agent:convert',
    access: 'write',
    awaitsAcceptedWork: 'write',
    params: [items],
    result: { type: 'object', properties: { total: count, successCount: count, skippedCount: count, failedCount: count } },
  },
  {
    ...native,
    channel: 'maker:cross-agent:detect',
    access: 'read',
    params: [{ type: 'string' }, { type: 'string' }],
    result: { type: 'object', properties: { items } },
  },
] as const satisfies readonly HostIpcEntry[];
