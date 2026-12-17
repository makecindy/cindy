import { localSshAccessEntry } from './sshAccess.js';
import { SSH_PROJECT_DIRECTORY_IPC } from './sshProjectDirectory.js';
import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const write = { ...native, access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;

const read = { ...native, access: 'read' } as const;
const nullable = { ...text, nullable: true } as const;
const id = { ...text, maxLength: 512, nonBlank: true } as const;
const pubkeyPath = { ...text, maxLength: 4096, nonBlank: true } as const;
const bool = { type: 'boolean' } as const;

const [statPath, listDirectory, makeDirectory] = SSH_PROJECT_DIRECTORY_IPC;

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
  { ...read, channel: 'maker:remote-ssh:build-install-cmd',
    params: [{ type: 'object', properties: { id, pubkeyPath } }],
    result: { type: 'object', properties: { command: text, platform: text } } },
  { ...write, channel: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
    params: [{ type: 'object', properties: { hostId: text, agent: { ...text, enum: ['cc', 'pi'] } } }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } },
  { ...read, channel: 'maker:remote-ssh:check-codex-auth',
    params: [{ type: 'object', properties: { id } }],
    result: { type: 'object', properties: { localExists: bool, remoteExists: bool, remoteMtime: nullable } } },
  { ...read, channel: 'maker:remote-ssh:list-local-keys', params: [],
    result: { type: 'object', properties: {
      keys: { type: 'array', items: { type: 'object', properties: {
        privateKeyPath: text, pubkeyPath: text, type: text, comment: text, fingerprintSha256: nullable,
        inAgent: bool, mtimeIso: nullable,
      } } },
      agentAvailable: bool,
    } } },
  listDirectory,
  makeDirectory,
  { ...read, channel: 'maker:remote-ssh:read-pubkey',
    params: [{ type: 'object', properties: { pubkeyPath } }],
    result: { type: 'object', properties: { content: text } } },
  statPath,
  localSshAccessEntry,
  { ...write, channel: 'worktree:generate-name',
    params: [{ type: 'object', properties: { taskText: text } }],
    result: { type: 'object', properties: { name: { ...text, nullable: true } } } },
];
