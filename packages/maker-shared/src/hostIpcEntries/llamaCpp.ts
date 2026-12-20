import type { HostIpcEntry } from '../hostIpcRegistry.js';

const mutation = {
  contractVersion: 1, audience: ['local'], access: 'write', nativeOnly: true,
  sender: 'trusted-app-renderer', documentScope: 'connection', awaitsAcceptedWork: true,
  params: [], result: { type: 'void' },
} as const;
const transfer = { ...mutation, timeoutMs: 86_400_000 } as const;

export const MAKER_LLAMACPP_IPC: readonly HostIpcEntry[] = [
  { ...mutation, channel: 'maker:llamacpp:cancel', timeoutMs: 120_000,
    params: [{ type: 'string', enum: ['cancel', 'pause', 'resume'], optional: true }] },
  { ...transfer, channel: 'maker:llamacpp:download', params: [{ type: 'object', properties: {
    repo: { type: 'string', maxLength: 193 }, file: { type: 'string', maxLength: 240 },
  } }] },
  { ...mutation, channel: 'maker:llamacpp:ensure' },
  { ...transfer, channel: 'maker:llamacpp:install' },
  { ...mutation, channel: 'maker:llamacpp:start', timeoutMs: 240_000 },
  { ...mutation, channel: 'maker:llamacpp:status', result: { type: 'json' } },
  { ...mutation, channel: 'maker:llamacpp:stop', timeoutMs: 120_000 },
];
