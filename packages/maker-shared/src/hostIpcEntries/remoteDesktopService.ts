import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL = 'remote-desktop:host-service-changed';

export const REMOTE_DESKTOP_SERVICE_IPC = {
  channel: 'remote-desktop:host-service', contractVersion: 1, audience: ['local'],
  nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection',
  access: 'write', timeoutMs: 15_000,
  params: [{ type: 'string', enum: ['permissions', 'stop'] }],
  result: { type: 'json' },
} as const satisfies HostIpcEntry;
