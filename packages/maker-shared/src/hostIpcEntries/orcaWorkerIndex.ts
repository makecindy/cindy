import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true } as const;
const workers = { type: 'array', items: { type: 'json' } } as const;
const local = { contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer', access: 'read' } as const;
export const ORCA_WORKER_INDEX_IPC = [
  { ...local, channel: 'local-db:orca-workflows:get-by-lead', params: [id], result: { type: 'json', nullable: true } },
  { ...local, channel: 'local-db:orca-workflows:get-by-worker-session', params: [id], result: { type: 'json', nullable: true } },
  { ...local, channel: 'local-db:orca-workflows:list-workers-by-lead', params: [id], result: workers },
  { ...local, channel: 'local-db:orca-workflows:list-workers-by-leads',
    params: [{ type: 'array', items: id, maxItems: 200 }], result: { type: 'record', values: workers } },
] as const satisfies readonly HostIpcEntry[];
