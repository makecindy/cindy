import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true } as const;
const opts = { type: 'json', optional: true } as const;

export const INPUT_TEXT_EDIT_IPC: readonly HostIpcEntry[] = [
  { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true, documentScope: 'connection',
    access: 'write', awaitsAcceptedWork: true, result: { type: 'json' },
    channel: 'maker:input:update-text', params: [id, id, { type: 'string' }, opts, opts, opts] },
];
