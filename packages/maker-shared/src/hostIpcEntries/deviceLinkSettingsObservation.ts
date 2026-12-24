import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL = 'device-link:settings-observation';

export const DEVICE_LINK_SETTINGS_OBSERVATION_IPC = [
  {
    channel: DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL, contractVersion: 1, access: 'write',
    documentScope: 'connection', nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer',
    params: [{ type: 'json' }], result: { type: 'json' },
  },
] as const satisfies readonly HostIpcEntry[];
