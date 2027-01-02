import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const BASE = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const APP_ID = { type: 'string', maxLength: 128, nonBlank: true } as const;
const GROUP: HostIpcSchema = {
  type: 'object',
  properties: {
    chatId: { type: 'string', maxLength: 128, nonBlank: true },
    name: { type: 'string', nonBlank: true },
  },
};

export const OFFICIAL_FEISHU_SETTINGS_IPC: readonly HostIpcEntry[] = [
  {
    ...BASE,
    channel: 'maker:hook-control:feishu-group-settings-set',
    access: 'write',
    params: [{
      type: 'object',
      properties: {
        appId: APP_ID,
        settings: {
          type: 'object',
          properties: {
            requireMention: { type: 'boolean' },
            alwaysUseThread: { type: 'boolean' },
            overrides: { type: 'record', maxEntries: 500, maxKeyLength: 128, values: { type: 'string', enum: ['origin', 'thread'] } },
          },
        },
      },
    }],
    result: { type: 'object', properties: { hook: { type: 'json' } } },
  },
  {
    ...BASE,
    channel: 'maker:hook-control:feishu-groups-list',
    access: 'read',
    params: [{ type: 'object', properties: { appId: APP_ID } }],
    result: { type: 'object', properties: { groups: { type: 'array', items: GROUP }, hook: { type: 'json', optional: true } } },
  },
];
