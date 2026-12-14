import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const limits = {
  workerSoftLimit: { type: 'number' },
  workerHardLimit: { type: 'number' },
  workerIdleReleaseMinutes: { type: 'number' },
} as const satisfies Record<string, HostIpcSchema>;

export const MAKER_COLLABORATION_SETTINGS_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:collaboration-settings:get',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  params: [],
  result: { type: 'object', properties: {
    ...limits,
    defaults: { type: 'object', properties: limits },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string' } },
  } },
}];
