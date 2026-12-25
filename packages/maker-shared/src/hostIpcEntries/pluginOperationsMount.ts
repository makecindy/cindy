import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { GHOSTS_IPC } from './ghosts.js';

const write = {
  contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer',
  access: 'write', awaitsAcceptedWork: true,
} as const;
const id = { type: 'string', nonBlank: true, maxLength: 256 } as const;

export const PLUGIN_OPERATIONS_MOUNT_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'ghosts:acknowledge-retirement', params: [id],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } },
  { ...write, channel: 'ghosts:handoff-delete', params: [id, id],
    result: { type: 'object', properties: { existed: { type: 'boolean' } } } },
  { ...write, channel: 'ghosts:usage-summary', params: [id],
    result: GHOSTS_IPC.find(entry => entry.channel === 'ghosts:usage-history-summary')!.result },
  { ...write, channel: 'maker:companion-payload-plugins',
    params: [id, { ...id, optional: true, nullable: true }, { type: 'boolean', optional: true, nullable: true },
      { type: 'string', enum: ['main', 'delegations'], optional: true }],
    result: { type: 'array', items: { type: 'string' } } },
];
