import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { BOT_RESOURCES_IPC } from './botResources.js';
import { COMPANION_CLOUD_IPC } from './companionCloud.js';
import { MAKER_COLLABORATION_SETTINGS_IPC } from './makerCollaborationSettings.js';

const settings = {
  contractVersion: 1, access: 'write', audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', result: MAKER_COLLABORATION_SETTINGS_IPC[0]!.result,
} as const;

const text = { type: 'string' } as const;
const identity = { botId: text, filename: text, expectedUpdatedAt: text };
const metadata = { filename: text, title: text, type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] }, updatedAt: text } as const;
const detail = { type: 'object', properties: { ...metadata, body: text } } as const;
const projects = BOT_RESOURCES_IPC.find(entry => entry.channel === 'local-db:bots:projects:list')!;
const cloudAction = COMPANION_CLOUD_IPC.find(entry => entry.channel === 'maker:companion-cloud:delete')!;
const botId = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const flag = { type: 'boolean' } as const;

export const WAVE4_BOT_RECORDS_IPC: readonly HostIpcEntry[] = [
  { ...settings, channel: 'local-db:bots:memory:delete', params: [{ type: 'object', properties: identity }], result: { type: 'void' } },
  { ...settings, channel: 'local-db:bots:memory:lesson', params: [{ type: 'object', properties: {
    botId, sessionId: botId, messageId: botId, body: { ...text, nonBlank: true, maxLength: 280 },
  } }], result: { type: 'void' } },
  { ...settings, channel: 'local-db:bots:memory:list', params: [text, { ...text, optional: true, nullable: true }], result: {
    type: 'array', items: { type: 'object', properties: { ...metadata, preview: text } },
  } },
  { ...settings, channel: 'local-db:bots:memory:read', params: [text, text], result: detail },
  { ...settings, channel: 'local-db:bots:memory:review', params: [{ type: 'object', properties: {
    botId, sessionId: botId, ids: { type: 'array', items: botId, maxItems: 40 },
    mode: { ...text, enum: ['auxiliary', 'current', 'explicit'] },
    provider: { ...text, optional: true }, model: { ...text, optional: true }, engine: { ...text, optional: true },
  } }], result: text },
  { ...settings, channel: 'local-db:bots:memory:update', params: [{ type: 'object', properties: { ...identity, title: text, body: text } }], result: detail },
  { ...settings, channel: 'local-db:bots:projects:set', params: [botId, { ...text, nonBlank: true, maxLength: 64 }, flag],
    result: projects.result },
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
  { ...settings, channel: 'maker:companion-cloud:set-sync', timeoutMs: cloudAction.timeoutMs, params: [{ ...botId, maxLength: 200 }, flag,
    { type: 'object', optional: true, properties: { clearCloud: { ...flag, optional: true } } }], result: cloudAction.result },
];
