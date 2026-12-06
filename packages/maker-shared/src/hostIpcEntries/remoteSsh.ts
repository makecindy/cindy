import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const PARAM: HostIpcSchema = { type: 'object', properties: {
  id: { type: 'string', nonBlank: true, maxLength: 255 },
} };
const RESULT: HostIpcSchema = { type: 'object', properties: {
  host: { type: 'object', nullable: true, properties: {
    config: { type: 'object', properties: {
      id: { type: 'string' },
      hostname: { type: 'string' },
      port: { type: 'number', integer: true },
      user: { type: 'string' },
      authMethod: { type: 'string', enum: ['agent', 'key'] },
      identityFileConfigured: { type: 'boolean' },
      source: { type: 'string', enum: ['ssh-config', 'manual'] },
      managedByCindy: { type: 'boolean' },
    } },
    status: { type: 'string', enum: ['disconnected', 'connecting', 'authenticating', 'ready', 'reconnecting', 'failed'] },
    statusChangedAt: { type: 'number' },
    lastAuthLabel: { type: 'string', optional: true },
  } },
} };

export const REMOTE_SSH_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:remote-ssh:connect', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: RESULT,
    timeoutMs: 245_000, awaitsAcceptedWork: true },
  { channel: 'maker:remote-ssh:disconnect', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: RESULT },
  // Connection admission, including hold, applies even to this read-only catalog.
  { channel: 'maker:remote-ssh:list-codex-models', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: { type: 'array', items: { type: 'json' } },
    timeoutMs: 60_000 },
];
