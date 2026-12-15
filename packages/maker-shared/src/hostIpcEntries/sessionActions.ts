import type { HostIpcEntry } from '../hostIpcRegistry.js';

const write = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
  nativeOnly: true, awaitsAcceptedWork: true } as const;
const id = { type: 'string', nonBlank: true } as const;
const ids = { type: 'array', maxItems: 500, items: { ...id, maxLength: 128 } } as const;

export const SESSION_ACTIONS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'local-db:sessions:dismiss-pending-alerts', params: [ids], result: { type: 'object',
    properties: { dismissed: { type: 'number', integer: true }, processed: ids, failed: ids } } },
  { ...write, channel: 'local-db:sessions:touchUserSend', params: [id, { type: 'number', optional: true }],
    result: { type: 'void' } },
];
