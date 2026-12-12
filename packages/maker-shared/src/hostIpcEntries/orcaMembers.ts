import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const str = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const text = { ...str, nullable: true } as const;
const member = { ok: { ...flag, literal: true }, workerId: id } as const;
const local = { contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const probe = { type: 'object', properties: {
  directory: str, baseRepo: text, branch: text, exists: flag, dirty: flag, isWorktree: flag,
  worktreeName: { ...str, optional: true }, headState: { ...str, optional: true },
  commonDir: text, checkoutRoot: text, realDirectory: text,
} } as const;
const project = { type: 'object', properties: { path: str, name: str, description: str, missing: flag } } as const;

const executionDevice = { type: 'object', properties: {
  deviceId: id, name: str, platform: text, supported: flag,
  supportsAgentDevice: { ...flag, optional: true }, supportsModelGroup: { ...flag, optional: true },
  supportsCompanionWorker: { ...flag, optional: true },
} } as const;

export const ORCA_MEMBERS_IPC = [
  { ...local, channel: 'maker:mark-orca-role', access: 'write', params: [id, { ...str, enum: ['lead', 'worker'] }], result: { type: 'void' } },
  { ...local, channel: 'maker:orca:execution-devices', access: 'read', params: [],
    result: { type: 'object', properties: { devices: { type: 'array', items: executionDevice } } } },
  { ...local, channel: 'maker:worker:project-context', access: 'read', params: [id, { ...str, maxLength: 32768, optional: true }],
    result: { type: 'oneOf', variants: [probe, { type: 'object', properties: {
      recordedDirectory: str, inherited: probe, selected: probe, dialogue: flag, projects: { type: 'array', items: project },
    } }] } },
  { ...local, channel: 'maker:worker:project-label', access: 'read', params: [{ ...str, maxLength: 128 }],
    result: { type: 'object', nullable: true, properties: { name: str, path: str } } },
  { ...local, channel: 'maker:worker:switch-focus', access: 'write',
    params: [{ type: 'object', properties: { leadSessionId: id, workerIdOrLabel: str } }], result: { type: 'object', properties: member } },
  { ...local, channel: 'maker:worker:update', access: 'write',
    params: [{ type: 'object', properties: { leadSessionId: id, workerId: id, role: { ...str, optional: true }, label: { ...str, optional: true } } }],
    result: { type: 'object', properties: { ...member, role: str, label: text } } },
] as const satisfies readonly HostIpcEntry[];
