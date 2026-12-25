import type { HostIpcEntry } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;

export const NEW_MAKER_PREFERENCES_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:get-new-maker-worktree-branch-pref', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'read', params: [{ type: 'object', properties: { baseRepo: { type: 'string', nonBlank: true } } }],
    result: { type: 'object', nullable: true, properties: {
      baseRepo: text, sourceBranch: text, revision: { type: 'number', integer: true },
    } } },
];
