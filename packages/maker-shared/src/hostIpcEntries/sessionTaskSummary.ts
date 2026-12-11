import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const SESSION_TASK_SUMMARY_IPC: readonly HostIpcEntry[] = [
  {
    contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
    channel: 'local-db:sessions:set-pinned-card-summaries',
    params: [{ type: 'boolean' }], result: { type: 'void' },
  },
];
