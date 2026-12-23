import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_WORKER_PERMISSION_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:sync-worker-creation-prefs',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    ipcKind: 'event',
    sender: 'trusted-app-renderer',
    params: [{ type: 'json' }],
    result: { type: 'void' },
  },
];
