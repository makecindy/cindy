import type { HostIpcEntry } from '../hostIpcRegistry.js';

const localWrite = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true, access: 'write',
} as const;
const id = { type: 'string', nonBlank: true } as const;
const optionalText = { type: 'string', optional: true } as const;
const limit = { type: 'number', optional: true, nullable: true } as const;
const ok = { type: 'object', properties: { ok: { type: 'boolean', literal: true } } } as const;
export const SESSIONS_MOUNT_IPC: readonly HostIpcEntry[] = [
  { ...localWrite, channel: 'maker:goal:clear', params: [id], result: ok },
  { ...localWrite, channel: 'maker:goal:pause', params: [id], result: ok },
  { ...localWrite, channel: 'maker:goal:resume', params: [id], result: ok },
  { ...localWrite, channel: 'maker:goal:update', params: [{ type: 'object', properties: {
    sessionId: id, patch: { type: 'object', properties: {
      objective: optionalText, maxTurns: limit, budgetTokens: limit, noProgressLimit: limit,
    } },
  } }], result: ok },
];
