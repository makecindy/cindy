import type { HostIpcEntry } from '../hostIpcRegistry.js';

const branch = {
  access: 'write', nativeOnly: true, documentScope: 'connection', audience: ['local'], sender: 'trusted-app-renderer',
  contractVersion: 1, awaitsAcceptedWork: 'write',
} as const;

export const SESSION_MUTATIONS_IPC = [
  { channel: 'maker:compact-session', access: 'write', nativeOnly: true, documentScope: 'connection',
    audience: ['local'], sender: 'trusted-app-renderer', contractVersion: 1, awaitsAcceptedWork: 'write',
    params: [{ type: 'string', nonBlank: true }, { type: 'string', optional: true }],
    result: { type: 'json', nullable: true } },
  { channel: 'maker:fork', ...branch, readActions: ['capabilities', 'status'],
    params: [{ type: 'json' }, { type: 'string', nonBlank: true, optional: true }], result: { type: 'json' } },
  { channel: 'maker:fork-strip-encrypted', ...branch, params: [{ type: 'string', nonBlank: true }], result: { type: 'json' } },
  { channel: 'maker:side-chat:v1', ...branch, params: [{ type: 'json' }], result: { type: 'json' } },
] as const satisfies readonly HostIpcEntry[];
