import { localSshAccessEntry } from './sshAccess.js';
import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const write = { ...native, access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;

export const WAVE4_SSH_IPC: readonly HostIpcEntry[] = [
  { ...native, access: 'read', channel: 'git-context:get-for-ssh-draft',
    params: [{ type: 'object', properties: {
      remoteHostId: { ...text, maxLength: 512, nonBlank: true },
      workingDir: { ...text, maxLength: 4096, nonBlank: true },
    } }],
    result: {
      type: 'object',
      nullable: true,
      properties: {
        kind: { ...text, enum: ['branch', 'detached'] },
        branch: { ...text, nullable: true },
        shortSha: { ...text, nullable: true },
      },
    } },
  { ...write, channel: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
    params: [{ type: 'object', properties: { hostId: text, agent: { ...text, enum: ['cc', 'pi'] } } }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } },
  localSshAccessEntry,
  { ...write, channel: 'worktree:generate-name',
    params: [{ type: 'object', properties: { taskText: text } }],
    result: { type: 'object', properties: { name: { ...text, nullable: true } } } },
];
