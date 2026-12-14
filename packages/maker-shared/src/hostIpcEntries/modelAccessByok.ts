import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const result: HostIpcSchema = { type: 'object', properties: {
  state: { type: 'string', enum: ['idle', 'syncing', 'ready', 'failed'] },
  providers: { type: 'array', items: { type: 'object', properties: {
    providerId: { type: 'string' }, state: { type: 'string', enum: ['ready', 'pending', 'unavailable'] },
  } } },
} };
const common = { contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer', params: [], result } as const;
export const MODEL_ACCESS_BYOK_IPC: readonly HostIpcEntry[] = [
  { ...common, channel: 'model-access:byok-retry', access: 'write' },
  { ...common, channel: 'model-access:byok-status', access: 'read' },
];
