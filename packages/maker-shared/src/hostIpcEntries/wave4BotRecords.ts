import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { MAKER_COLLABORATION_SETTINGS_IPC } from './makerCollaborationSettings.js';

const settings = {
  contractVersion: 1, access: 'write', audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', result: MAKER_COLLABORATION_SETTINGS_IPC[0]!.result,
} as const;

const text = { type: 'string' } as const;
const identity = { botId: text, filename: text, expectedUpdatedAt: text };
const metadata = { filename: text, title: text, type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] }, updatedAt: text } as const;
const detail = { type: 'object', properties: { ...metadata, body: text } } as const;

export const WAVE4_BOT_RECORDS_IPC: readonly HostIpcEntry[] = [
  { ...settings, channel: 'local-db:bots:memory:delete', params: [{ type: 'object', properties: identity }], result: { type: 'void' } },
  { ...settings, channel: 'local-db:bots:memory:list', params: [text, { ...text, optional: true, nullable: true }], result: {
    type: 'array', items: { type: 'object', properties: { ...metadata, preview: text } },
  } },
  { ...settings, channel: 'local-db:bots:memory:read', params: [text, text], result: detail },
  { ...settings, channel: 'local-db:bots:memory:update', params: [{ type: 'object', properties: { ...identity, title: text, body: text } }], result: detail },
  { ...settings, channel: 'maker:collaboration-settings:reset', params: [] },
  { ...settings, channel: 'maker:collaboration-settings:set', params: [{
    type: 'oneOf', variants: [
      { type: 'object', properties: {
        key: { type: 'string', enum: ['workerSoftLimit', 'workerHardLimit', 'workerIdleReleaseMinutes'] },
        value: { type: 'number', integer: true },
      } },
      { type: 'object', properties: {
        key: { type: 'string', enum: ['remoteWorkerModel'] },
        value: { type: 'object', nullable: true, properties: {
          agent: { type: 'string', enum: ['codex', 'claude-code', 'pi', 'acp'] },
          model: { type: 'string', nonBlank: true, maxLength: 512 },
          providerId: { type: 'string', optional: true, maxLength: 512 },
          effort: { type: 'string', optional: true, maxLength: 32 },
        } },
      } },
    ],
  }] },
];
