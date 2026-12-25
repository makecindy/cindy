import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const VIEWER_RELAY_IPC = {
  channel: 'remote-viewer:host-relay', contractVersion: 1, audience: ['local'],
  nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection',
  access: 'write', timeoutMs: 120_000,
  params: [{ type: 'string', maxLength: 256, nonBlank: true }, { type: 'json' }],
  result: { type: 'json' },
} as const satisfies HostIpcEntry;

export const LIVE_SCREEN_REPLY_IPC = {
  ...VIEWER_RELAY_IPC, channel: 'ghosts:live-screen-view:resolve',
  sender: 'trusted-main-window-main-frame', timeoutMs: 15_000,
  params: [{ type: 'json' }], result: { type: 'boolean' },
} as const satisfies HostIpcEntry;
