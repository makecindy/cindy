import type { HostIpcEntry } from '../hostIpcRegistry.js';

const write = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write', awaitsAcceptedWork: true,
} as const;
const id = { type: 'string', nonBlank: true } as const;

export const LOCAL_DB_RECORDS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'local-db:messages:updateAgentMeta',
    params: [id, id, { type: 'record', values: { type: 'json' }, nullable: true }], result: { type: 'void' } },
  { ...write, channel: 'local-db:recent-workdirs:remove',
    params: [{ type: 'object', properties: { path: id } }],
    result: { type: 'object', properties: { deleted: { type: 'boolean' } } } },
];
