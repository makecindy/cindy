import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { BOT_MODEL_ROUTE } from './botImSettings.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const optionalText = { ...text, optional: true } as const;
const nullableText = { ...text, nullable: true } as const;
const nullableNumber = { ...number, nullable: true } as const;
const texts = { type: 'array', items: text } as const;
const json = { type: 'json' } as const;
const modelOverride = { type: 'object', nullable: true, properties: { model: text, providerId: nullableText, effort: text, fastMode: { type: 'oneOf', variants: [flag, { ...text, enum: ['ultrafast'] }] } } } as const;
const modelChain = { type: 'array', items: BOT_MODEL_ROUTE } as const;
const capabilityMode = { ...text, enum: ['inherit', 'allowlist'] } as const;

const profile = (extended: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    id: text, name: text, description: text, identitySource: text, userContextSource: text,
    gender: { ...optionalText, enum: ['male', 'female'] },
    invitation: { type: 'object', optional: true, properties: {
      stage: { ...text, enum: ['profile', 'skills', 'avatar', 'welcome', 'ready', 'failed'] },
      avatarSkipped: { ...flag, optional: true }, avatarRequested: { ...flag, optional: true },
    } },
    avatar: text, avatarColor: text, enabled: flag, hiddenAt: nullableNumber, pinnedAt: nullableNumber,
    failureReason: nullableText, needsAttention: flag, status: text, templateId: optionalText,
    currentVersion: number, canonicalSessionId: optionalText, homeDir: text,
    lastMessagePreview: nullableText, lastMessageAt: nullableNumber, lastMessageRole: nullableText,
    ...(extended ? {
      unreadMessageIds: { ...texts, optional: true },
      unreadMessageTimes: { type: 'array', items: number, optional: true },
    } : {}),
    unreadCount: number, createdAt: number, updatedAt: number, skills: texts,
    inboxSnooze: { type: 'object', optional: true, properties: {
      snoozedUntil: nullableText, snoozedAt: nullableText, userSendAt: nullableText,
    } },
    capabilities: { type: 'object', properties: {
      model: text, modelOverride, providerId: { ...nullableText, optional: true }, effort: text,
      fastMode: { type: 'oneOf', variants: [flag, { ...text, enum: ['ultrafast'] }] }, harness: text,
      modelChain, modelChainOverride: { ...modelChain, nullable: true },
      skillMode: capabilityMode, skillsExcluded: texts, toolsetMode: capabilityMode, toolsets: texts,
      mcpMode: capabilityMode, mcpServers: texts, mcpServerNames: { type: 'record', values: text, optional: true },
      memory: flag, permissions: { ...text, enum: ['ask', 'auto', 'trusted'] },
      inputHandoff: { ...flag, literal: false, optional: true },
      allowSchedulerFollow: { ...flag, literal: true, optional: true },
      projectMode: { ...flag, literal: true, optional: true },
    } },
    sessions: { type: 'array', items: { type: 'object', properties: {
      id: text, title: text, kind: text, updatedAt: number, status: text, role: text,
      groupId: optionalText, profileVersion: number,
      ...(extended ? {
        threadLinkArchived: { ...flag, optional: true },
        unreadCount: { ...number, optional: true },
        unreadMessageIds: { ...texts, optional: true },
        unreadMessageTimes: { type: 'array', items: number, optional: true },
        lastMessageAt: { ...nullableNumber, optional: true },
        lastMessagePreview: { ...nullableText, optional: true },
      } : {}),
      threadRoot: { type: 'object', optional: true, properties: { rootSessionId: text, rootClientId: text } },
      runtimeSnapshot: { type: 'object', optional: true, properties: {
        profileVersion: number, agentKind: text, status: text, preparedAt: number,
        appliedAt: { ...number, optional: true }, failedAt: { ...number, optional: true },
        failure: { type: 'record', values: json, optional: true },
        configured: { type: 'record', values: json }, resolved: { type: 'record', values: json },
      } },
    } } },
  },
});

const botId = { ...text, nonBlank: true, maxLength: 128 } as const;

const get = (extended: boolean): HostIpcEntry => ({
  channel: extended ? 'local-db:bots:get:v2' : 'local-db:bots:get', access: 'read', contractVersion: extended ? 2 : 1,
  audience: ['local'], sender: 'trusted-app-renderer',
  params: [botId],
  result: profile(extended),
});
const list = (extended: boolean): HostIpcEntry => ({
  channel: extended ? 'local-db:bots:list:v2' : 'local-db:bots:list', access: 'read', contractVersion: extended ? 2 : 1,
  audience: ['local'], sender: 'trusted-app-renderer',
  params: [{ type: 'object', optional: true, nullable: true, properties: {
    lastReadAtByBotId: { type: 'record', values: json, optional: true },
    welcomeContext: { ...json, optional: true }, locale: optionalText,
  } }],
  result: { type: 'array', items: profile(extended) },
});

export const BOT_PROFILES_IPC: readonly HostIpcEntry[] = [
  get(false), get(true),
  list(false), list(true),
  {
    channel: 'local-db:bots:workbench:follow-scopes', access: 'read', contractVersion: 1,
    audience: ['local'], sender: 'trusted-app-renderer', params: [],
    result: { type: 'array', items: { type: 'object', properties: {
      botId: text, directories: texts, sessionIds: texts, delegatedSessionIds: texts,
    } } },
  },
];
