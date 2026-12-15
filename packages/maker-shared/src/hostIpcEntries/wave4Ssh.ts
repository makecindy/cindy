import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;

export const WAVE4_SSH_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
    params: [{ type: 'object', properties: { hostId: text, agent: { ...text, enum: ['cc', 'pi'] } } }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } },
  { ...native, channel: 'worktree:generate-name',
    params: [{ type: 'object', properties: { taskText: text } }],
    result: { type: 'object', properties: { name: { ...text, nullable: true } } } },
];
