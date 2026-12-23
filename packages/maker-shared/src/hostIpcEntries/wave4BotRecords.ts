import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { BOT_PROFILES_IPC } from './botProfiles.js';
import { BOT_RESOURCES_IPC } from './botResources.js';
import { COMPANION_CLOUD_IPC } from './companionCloud.js';
import { MAKER_COLLABORATION_SETTINGS_IPC } from './makerCollaborationSettings.js';

const base = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection',
} as const;
const settings = {
  ...base, access: 'write', result: MAKER_COLLABORATION_SETTINGS_IPC[0]!.result,
} as const;

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const nullableNumber = { ...number, nullable: true } as const;
const integer = { ...number, integer: true } as const;
const identity = { botId: text, filename: text, expectedUpdatedAt: text };
const metadata = { filename: text, title: text, type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] }, updatedAt: text } as const;
const detail = { type: 'object', properties: { ...metadata, body: text } } as const;
const projects = BOT_RESOURCES_IPC.find(entry => entry.channel === 'local-db:bots:projects:list')!;
const profileGet = BOT_PROFILES_IPC.find(entry => entry.channel === 'local-db:bots:get')!;
const cloudAction = COMPANION_CLOUD_IPC.find(entry => entry.channel === 'maker:companion-cloud:delete')!;
const botId = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const groupId = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const flag = { type: 'boolean' } as const;
const lifecycleActions = ['pause', 'resume', 'restart', 'delete'];
const count = { type: 'number', integer: true } as const;
const lifecycleResult = { type: 'object', properties: {
  botId: text,
  action: { type: 'string', enum: lifecycleActions },
  status: { type: 'string', enum: ['active', 'paused', 'error', 'archived', 'deleting', 'deleted'] },
  affected: { type: 'object', properties: {
    sessions: count, routes: count, automations: count, delegations: count, deliveries: count, worktrees: count,
  } },
  warnings: { type: 'array', items: text, optional: true },
} } as const;

const readIdentifier = { ...text, nonBlank: true, maxLength: 200 } as const;
const readOwner = { type: 'object', properties: { dataOwnerId: readIdentifier, generation: integer } } as const;
const readIdentity = {
  type: 'oneOf',
  variants: [
    { type: 'object', properties: { kind: { ...text, enum: ['bot', 'group', 'thread'] }, id: readIdentifier } },
    { type: 'object', properties: { kind: { ...text, enum: ['remote-bot'] }, deviceId: readIdentifier, botId: readIdentifier } },
  ],
} as const;
const readPosition = {
  type: 'object',
  properties: {
    identity: readIdentity,
    initialAt: { ...integer, optional: true },
    ackAt: { ...integer, optional: true },
    legacyFloor: { ...integer, optional: true },
  },
} as const;

const groupBotKeyParam = { type: 'object', properties: { groupId, botId } } as const;
const groupBotModelRoute = {
  type: 'object',
  nullable: true,
  properties: {
    agentKind: { ...text, enum: ['claude-code', 'codex', 'pi', 'acp'] },
    model: { ...text, nonBlank: true },
    providerId: { ...text, nullable: true, optional: true },
    effort: { ...text, nullable: true, optional: true },
    fastMode: { ...flag, optional: true },
    modelGroup: { ...text, nullable: true, optional: true },
    agentDeviceId: { ...text, nullable: true, optional: true, maxLength: 128 },
  },
} as const;
const groupBotPatch = {
  type: 'object',
  properties: {
    projectMode: { ...text, enum: ['follow', 'project', 'none'], optional: true },
    projectDir: { ...text, nullable: true, optional: true },
    modelRoute: { ...groupBotModelRoute, optional: true },
    systemPrompt: { ...text, maxLength: 8_000, optional: true },
    allowGuestMemory: { ...flag, optional: true },
    whoCanAsk: { ...text, enum: ['all', 'trusted'], optional: true },
    trustedMemberIds: { type: 'array', items: text, optional: true },
    guestPermission: { ...text, enum: ['chat', 'read-only-project', 'auto', 'same-as-owner'], optional: true },
    idleGuestLimitEnabled: { ...flag, optional: true },
    idleGuestLimitMax: { ...integer, optional: true },
  },
} as const;
const groupBotSettingsView: HostIpcSchema = {
  type: 'object',
  properties: {
    settings: {
      type: 'object',
      properties: {
        projectMode: { ...text, enum: ['follow', 'project', 'none'] },
        projectDir: { ...text, nullable: true },
        modelRoute: groupBotModelRoute,
        systemPrompt: text,
        allowGuestMemory: flag,
        whoCanAsk: { ...text, enum: ['all', 'trusted'] },
        trustedMemberIds: { type: 'array', items: text },
        guestPermission: { ...text, enum: ['chat', 'read-only-project', 'auto', 'same-as-owner'] },
        idleGuestLimitEnabled: flag,
        idleGuestLimitMax: integer,
      },
    },
    runtime: {
      type: 'object',
      properties: {
        consecutiveGuestReplies: integer,
        guestPaused: flag,
        lastOwnerSeq: { ...text, nullable: true },
      },
    },
    effectiveProjectDir: { ...text, nullable: true },
    availableProjects: {
      type: 'array',
      items: { type: 'object', properties: { path: text, name: text } },
    },
    botProfile: {
      type: 'object',
      optional: true,
      properties: {
        agentKind: { ...text, enum: ['claude-code', 'codex', 'pi', 'acp'] },
        model: text,
        providerId: { ...text, nullable: true, optional: true },
        agentDeviceId: { ...text, nullable: true, optional: true },
        effort: { ...text, nullable: true, optional: true },
      },
    },
  },
};

export const WAVE4_BOT_RECORDS_IPC: readonly HostIpcEntry[] = [
  {
    ...base, access: 'write', channel: 'local-db:bots:dm-thread:ensure',
    params: [{ type: 'object', properties: { botId, rootSessionId: botId, rootClientId: { ...text, nonBlank: true, maxLength: 256 } } }],
    result: {
      type: 'oneOf',
      variants: [
        { type: 'object', properties: { ok: { ...flag, literal: true }, sessionId: text, created: flag } },
        { type: 'object', properties: {
          ok: { ...flag, literal: false },
          errorCode: { ...text, enum: ['BOT_UNAVAILABLE', 'NO_MODEL', 'ROOT_UNAVAILABLE'] },
          message: text,
        } },
      ],
    },
  },
  {
    ...base, access: 'write', channel: 'local-db:bots:dm-thread:list',
    params: [{ type: 'object', properties: { botId, rootSessionId: botId } }],
    result: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sessionId: text, rootSessionId: text, rootClientId: text,
          replyCount: number, lastReplyAt: nullableNumber, lastAssistantAt: nullableNumber, createdAt: number,
        },
      },
    },
  },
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
  { ...base, access: 'write', channel: 'local-db:bots:update', params: [{ type: 'json' }], result: profileGet.result },
  { ...settings, channel: 'maker:bot-lifecycle:action', timeoutMs: cloudAction.timeoutMs, params: [{ type: 'object', properties: {
    botId,
    action: { type: 'string', enum: lifecycleActions },
    confirmName: { ...text, optional: true, maxLength: 512 },
    keepLocalProject: { ...flag, optional: true },
    keepTaskHistory: { ...flag, optional: true },
    worktreeDisposition: { type: 'string', enum: ['recycle', 'retain'], optional: true },
  } }], result: lifecycleResult },
  {
    ...base, access: 'write', readActions: ['snapshot'], channel: 'maker:bot-read-state',
    params: [{
      type: 'oneOf',
      variants: [
        { type: 'object', properties: { action: { ...text, enum: ['snapshot'] }, owner: readOwner, cursor: { ...text, maxLength: 1024, optional: true } } },
        { type: 'object', properties: { action: { ...text, enum: ['merge'] }, owner: readOwner, positions: { type: 'array', items: readPosition, maxItems: 128 } } },
      ],
    }],
    result: {
      type: 'object',
      properties: {
        owner: readOwner,
        instanceId: text,
        revision: integer,
        positions: { type: 'array', items: readPosition },
        nextCursor: { ...text, optional: true },
      },
    },
  },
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
  { ...base, access: 'read', channel: 'maker:group-bot-settings:get', params: [groupBotKeyParam], result: groupBotSettingsView },
  { ...base, access: 'write', channel: 'maker:group-bot-settings:resume-guests', params: [groupBotKeyParam], result: groupBotSettingsView },
  { ...base, access: 'write', channel: 'maker:group-bot-settings:set', params: [{ type: 'object', properties: { groupId, botId, patch: groupBotPatch } }], result: groupBotSettingsView },
];
