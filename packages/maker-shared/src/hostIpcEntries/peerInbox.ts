import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const json = { type: 'json' } as const;

export const PEER_INBOX_IPC = [
  { ...local, access: 'write', channel: 'maker:peer-inbox:act', params: [json], result: json },
  { ...local, access: 'read', channel: 'maker:peer-inbox:snapshot', params: [], result: json },
  { ...local, access: 'read', channel: 'maker:peer-inbox:thread',
    params: [{ type: 'object', properties: { threadId: { type: 'string', nonBlank: true, maxLength: 36 } } }], result: json },
] as const satisfies readonly HostIpcEntry[];
