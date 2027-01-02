import type { HostIpcEntry } from '../hostIpcRegistry.js';

const writer = {
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  audience: ['local'],
  sender: 'trusted-app-renderer',
  contractVersion: 1,
  awaitsAcceptedWork: 'write',
} as const;
const id = { type: 'string', nonBlank: true } as const;

export const SESSION_RECORD_FINALIZATION_IPC = [
  {
    ...writer,
    channel: 'local-db:sessions:discard-unused',
    params: [id],
    result: { type: 'json' },
  },
  {
    ...writer,
    channel: 'local-db:sessions:patch-meta',
    params: [id, { type: 'json' }],
    result: { type: 'json' },
  },
  {
    ...writer,
    channel: 'local-db:sessions:project-archive',
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
] as const satisfies readonly HostIpcEntry[];
