import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const SESSION_MUTATIONS_IPC = [
  {
    channel: 'maker:compact-session',
    access: 'write',
    nativeOnly: true,
    documentScope: 'connection',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    contractVersion: 1,
    awaitsAcceptedWork: 'write',
    params: [{ type: 'string', nonBlank: true }, { type: 'string', optional: true }],
    result: { type: 'json', nullable: true },
  },
] as const satisfies readonly HostIpcEntry[];
