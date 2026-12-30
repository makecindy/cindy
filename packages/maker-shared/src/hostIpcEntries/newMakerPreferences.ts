import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const json: HostIpcSchema = { type: 'json' };
const local = { contractVersion: 1, audience: ['local'] as const, sender: 'trusted-app-renderer' as const };

export const NEW_MAKER_PREFERENCES_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:get-new-maker-worktree-branch-pref', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'read', params: [{ type: 'object', properties: { baseRepo: { type: 'string', nonBlank: true } } }],
    result: { type: 'object', nullable: true, properties: {
      baseRepo: text, sourceBranch: text, revision: { type: 'number', integer: true },
    } } },
  { ...local, channel: 'maker:new-maker-defaults:get-snapshot', access: 'read', params: [], result: json },
  { ...local, channel: 'maker:new-maker-defaults:import-window', access: 'write', params: [json], result: json },
  { ...local, channel: 'maker:sync-new-maker-draft', ipcKind: 'event', access: 'write', params: [json], result: { type: 'void' } },
];
