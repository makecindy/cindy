import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const count = { type: 'number', integer: true } as const;
export const botRotationSchema = {
  type: 'object', properties: {
    softMessages: count, hardMessages: count, softBytes: count, hardBytes: count,
    idleMinutes: count, intervalMinutes: count, contextTokens: { ...count, optional: true },
  },
} as const satisfies HostIpcSchema;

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
    botRotation: { ...botRotationSchema, optional: true },
    remoteWorkerModel: { type: 'object', optional: true, properties: {
      agent: { type: 'string', enum: ['codex', 'claude-code', 'pi', 'acp'] },
      model: { type: 'string', nonBlank: true, maxLength: 512 },
      providerId: { type: 'string', optional: true, maxLength: 512 },
      effort: { type: 'string', optional: true, maxLength: 32 },
    } },
    defaults: { type: 'object', properties: limits },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string' } },
  } },
}];
