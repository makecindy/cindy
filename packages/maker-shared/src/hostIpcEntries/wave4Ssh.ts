import { sshDeviceHostsEntry } from './sshDeviceHosts.js';
import { localSshAccessEntry } from './sshAccess.js';
import { SSH_PROJECT_DIRECTORY_IPC } from './sshProjectDirectory.js';
import { SSH_HOST_SNAPSHOT_SCHEMA } from './closedRemoteSshManagement.js';
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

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
const requestId = { ...text, maxLength: 36, nonBlank: true } as const;
const phase = (...values: string[]) => ({ ...text, enum: values });
const keyAction = { ...write, timeoutMs: 45_000,
  params: [{ type: 'object', properties: {} }, { type: 'oneOf', variants: [
    { type: 'object', properties: { phase: phase('offer') } },
    { type: 'object', properties: { phase: phase('begin', 'settle'), requestId } },
  ] }],
  result: { type: 'oneOf', variants: [
    { type: 'object', properties: { requestId } },
    { type: 'object', properties: { requestId, begun: { ...bool, literal: true } } },
    { type: 'object', properties: { requestId, settled: { ...bool, literal: true } } },
  ] } } as const;

const port = { type: 'number', integer: true } as const;
const agentProxy = { type: 'oneOf', optional: true, nullable: true, variants: [
  { type: 'object', properties: { enabled: bool, mode: phase('env'), proxyUrl: text } },
  { type: 'object', properties: { enabled: bool, mode: phase('tunnel'), localHost: text, localPort: port, remotePort: port } },
] } as const;
const hostInput = (extra: Record<string, HostIpcSchema> = {}) => [{ type: 'object', properties: {
  id, displayName: { ...text, optional: true }, hostname: text, port: { ...port, optional: true }, user: text,
  authMethod: { ...phase('agent', 'key'), optional: true }, identityFile: { ...text, optional: true }, agentProxy, ...extra,
} }] as const;
const okResult = { type: 'object', properties: { ok: { ...bool, literal: true } } } as const;
const savedHost = { type: 'oneOf', variants: [{ type: 'object', properties: { host: SSH_HOST_SNAPSHOT_SCHEMA } }, okResult] } as const;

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
  { ...write, channel: 'maker:remote-ssh:add', params: hostInput(), result: savedHost },
  { ...keyAction, channel: 'maker:remote-ssh:add-key-to-agent' },
  { ...read, channel: 'maker:remote-ssh:build-install-cmd',
    params: [{ type: 'object', properties: { id, pubkeyPath } }],
    result: { type: 'object', properties: { command: text, platform: text } } },
  { ...write, channel: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
    params: [{ type: 'object', properties: { hostId: text, agent: { ...text, enum: ['cc', 'pi'] } } }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } },
  { ...read, channel: 'maker:remote-ssh:check-codex-auth',
    params: [{ type: 'object', properties: { id } }],
    result: { type: 'object', properties: { localExists: bool, remoteExists: bool, remoteMtime: nullable } } },
  { ...keyAction, channel: 'maker:remote-ssh:generate-key' },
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
  { ...write, channel: 'maker:remote-ssh:remove', params: [{ type: 'object', properties: { id } }], result: okResult },
  statPath,
  { ...write, channel: 'maker:remote-ssh:sync-codex-auth', timeoutMs: 45_000,
    params: [{ type: 'object', properties: { id } }],
    result: { type: 'object', properties: {
      ok: { ...bool, literal: true },
      daemonRestart: { type: 'oneOf', variants: [
        { type: 'object', properties: { ok: { ...bool, literal: true }, deferred: { ...bool, literal: true, optional: true } } },
        { type: 'object', properties: { ok: { ...bool, literal: false }, reason: phase('pkill_failed') } },
      ] },
    } } },
  { ...write, channel: 'maker:remote-ssh:update',
    params: hostInput({ identityFileUnchanged: { ...bool, optional: true } }), result: savedHost },
  localSshAccessEntry, sshDeviceHostsEntry,
  { ...write, channel: 'worktree:generate-name',
    params: [{ type: 'object', properties: { taskText: text } }],
    result: { type: 'object', properties: { name: { ...text, nullable: true } } } },
  { ...write, channel: 'worktree:generate-name:v2',
    params: [{ type: 'object', properties: { taskText: text, prefix: { ...text, optional: true } } }],
    result: { type: 'object', properties: { name: { ...text, nullable: true } } } },
];
