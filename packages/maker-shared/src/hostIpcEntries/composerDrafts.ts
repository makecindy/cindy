import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { audience: ['local'], contractVersion: 1, sender: 'trusted-app-renderer', nativeOnly: true } as const;

export const COMPOSER_DRAFTS_IPC = [
  { ...local, channel: 'maker:composer-draft:list', access: 'read', params: [], result: { type: 'json' } },
  { ...local, channel: 'maker:composer-draft:mutate', access: 'write', params: [{ type: 'json' }], result: { type: 'json' } },
] as const satisfies readonly HostIpcEntry[];
