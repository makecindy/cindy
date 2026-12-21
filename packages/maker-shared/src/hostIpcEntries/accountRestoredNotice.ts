import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const ACCOUNT_RESTORED_NOTICE_IPC = [
  {
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    documentScope: 'connection',
    params: [],
    result: { type: 'boolean' },
    channel: 'auth:account-deletion:consume-restored-notice',
  },
] as const satisfies readonly HostIpcEntry[];
