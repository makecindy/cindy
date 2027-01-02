import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const base = {
  audience: ['local'],
  nativeOnly: true,
  documentScope: 'connection',
  contractVersion: 1,
  sender: 'trusted-app-renderer',
} as const;

const write = { ...base, access: 'write' } as const;
const read = { ...base, access: 'read' } as const;

const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const string = { type: 'string' } as const;
const nullable = { ...string, nullable: true } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });

const connectionId = { type: 'string', nonBlank: true, maxLength: 32 } as const;
const sessionId = { type: 'string', nonBlank: true, maxLength: 200 } as const;
const chatId = { type: 'string', nonBlank: true, maxLength: 32 } as const;

const emojiLevel = choice('off', 'minimal', 'expressive');
const groupQuoteMode = choice('off', 'first', 'all');
const dmQuoteMode = choice('off', 'first');
const activationMode = choice('mention', 'always');

const telegramBehaviorResult = object({
  emojiReactions: emojiLevel,
  replyQuoteGroup: groupQuoteMode,
  replyQuoteDm: dmQuoteMode,
  groupActivation: optional({ type: 'record', values: activationMode }),
});

const telegramPersonaSetResult = object({
  persona: object({ botName: string, soul: string }),
  profileSynced: optional(flag),
});

const imChannel = choice('feishu', 'telegram', 'discord', 'dingtalk', 'wecom');
const imChatKey = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const permissionMode = choice('ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions');
const agentKind = choice('claude-code', 'codex', 'pi', 'acp');
const nullablePermission = { ...permissionMode, nullable: true } as const;

const chatRoute = object({
  agentKind,
  model: string,
  providerId: nullable,
  agentDeviceId: nullable,
  effort: string,
  modelGroup: optional(nullable),
});
const chatRouteInput = object({
  agentKind,
  model: string,
  providerId: optional(nullable),
  agentDeviceId: optional(nullable),
  effort: string,
  modelGroup: optional(nullable),
});
const nullableRoute = { ...chatRoute, nullable: true } as const;
const projectConfig = { ...object({ route: nullableRoute, permissionMode: nullablePermission }), nullable: true } as const;

const chatSettingsView = object({
  chatId: string,
  kind: choice('group', 'channel', 'dm'),
  name: nullable,
  avatarUrl: nullable,
  project: { ...object({ token: string, name: string, available: flag, config: projectConfig }), nullable: true },
  route: nullableRoute,
  permissionMode: nullablePermission,
  members: flag,
  membersPaused: flag,
  memberLimit: optional(integer),
});

const chatSettingsList = object({
  'channel': imChannel,
  connected: flag,
  source: choice('remote', 'local'),
  listError: { ...choice('permission', 'unavailable'), nullable: true },
  chats: list(chatSettingsView),
  projects: list(object({ token: string, name: string, permissionMode: nullablePermission })),
  channelProject: { ...object({ name: string, available: flag, config: projectConfig }), nullable: true },
});

const chatSettingsPatch = object({
  projectToken: optional(nullable),
  route: optional({ ...chatRouteInput, nullable: true }),
  permissionMode: optional(nullablePermission),
  members: optional(flag),
  memberLimit: optional(integer),
});

const feishuChannel = choice('feishu');
const feishuChatView = object({ ...chatSettingsView.properties, receiveTopicVideos: optional(flag) });
const feishuChatList = object({ ...chatSettingsList.properties, chats: list(feishuChatView) });
const feishuChatPatch = object({ ...chatSettingsPatch.properties, receiveTopicVideos: optional(flag) });

const imChannelV3 = choice('feishu', 'telegram', 'discord', 'dingtalk', 'wecom', 'imessage');
const imChatKeyV3 = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const memberPermission = choice('default', 'all');
const optionalConnectionId = optional({ ...connectionId, nullable: true });
const companionDefaults = {
  ...object({
    botId: string,
    name: string,
    route: nullableRoute,
    permissionMode,
  }),
  nullable: true,
} as const;
const chatSettingsViewV3 = object({
  ...chatSettingsView.properties,
  memberPermission: optional(memberPermission),
  groupActivation: optional(activationMode),
  receiveTopicVideos: optional(flag),
});
const chatSettingsListV3 = object({
  ...chatSettingsList.properties,
  'channel': imChannelV3,
  chats: list(chatSettingsViewV3),
  companionDefaults: optional(companionDefaults),
});
const chatSettingsPatchV3 = object({
  ...chatSettingsPatch.properties,
  memberPermission: optional(memberPermission),
  groupActivation: optional(activationMode),
  receiveTopicVideos: optional(flag),
});
const chatSettingsViewV4 = object({ ...chatSettingsViewV3.properties, inheritedEffort: optional(string) });
const chatSettingsListV4 = object({ ...chatSettingsListV3.properties, chats: list(chatSettingsViewV4) });
const chatSettingsPatchV4 = object({ ...chatSettingsPatchV3.properties, inheritedEffort: optional(string) });
const existingTasks = list(object({
  sessionId: string,
  title: string,
  'channel': string,
  personal: flag,
  workspace: nullable,
  followsDefault: flag,
}));

const projectUses = list(object({
  workspace: string,
  'channel': string,
  scope: { type: 'string', enum: ['default', 'dm', 'chat'] },
  name: nullable,
}));

const lanesPayload = object({
  connectionId: string,
  lanes: list(object({
    sessionId: string,
    kind: choice('owner-dm', 'group', 'topic', 'guest-dm'),
    chatId: nullable,
    threadId: nullable,
    name: nullable,
    state: choice('idle', 'running', 'failed'),
    lastActivityAt: { type: 'number', nullable: true },
    contextMessageCount: { type: 'number', integer: true },
  })),
});

export const IM_COLD_SETTINGS_IPC = [
  {
    ...write,
    channel: 'botImConnection:archive-lane',
    params: [object({ id: connectionId, sessionId })],
    result: lanesPayload,
  },
  {
    ...read,
    channel: 'botImConnection:list-lanes',
    params: [object({ id: connectionId })],
    result: lanesPayload,
  },
  {
    ...write,
    channel: 'botImConnection:reset-lane',
    timeoutMs: 45_000,
    params: [object({ id: connectionId, sessionId })],
    result: lanesPayload,
  },
  {
    ...write,
    channel: 'discordBot:set-lifecycle-announcement',
    params: [object({ enabled: flag })],
    result: object({ ok: flag, lifecycleAnnouncement: flag }),
  },
  {
    ...write,
    channel: 'feishuBot:set-lifecycle-announcement',
    params: [object({ enabled: flag })],
    result: object({ ok: { ...flag, literal: true } }),
  },
  {
    ...read,
    channel: 'maker:im-chat-settings:list',
    params: [imChannel, object({ refresh: optional(flag), summary: optional(flag) })],
    result: chatSettingsList,
  },
  {
    ...read,
    channel: 'maker:im-chat-settings:list:v2',
    params: [feishuChannel, object({ refresh: optional(flag), summary: optional(flag) })],
    result: feishuChatList,
  },
  {
    ...read,
    channel: 'maker:im-chat-settings:list:v3',
    params: [imChannelV3, object({ refresh: optional(flag), summary: optional(flag), connectionId: optionalConnectionId })],
    result: chatSettingsListV3,
  },
  {
    ...read,
    channel: 'maker:im-chat-settings:list:v4',
    params: [imChannelV3, object({ refresh: optional(flag), summary: optional(flag), connectionId: optionalConnectionId })],
    result: chatSettingsListV4,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:resume-members',
    params: [imChannel, imChatKey, nullable],
    result: chatSettingsView,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:resume-members:v2',
    params: [feishuChannel, imChatKey, nullable],
    result: feishuChatView,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:resume-members:v3',
    params: [imChannelV3, imChatKeyV3, nullable, optionalConnectionId],
    result: chatSettingsViewV3,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:resume-members:v4',
    params: [imChannelV3, imChatKeyV3, nullable, optionalConnectionId],
    result: chatSettingsViewV4,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:set',
    params: [imChannel, imChatKey, chatSettingsPatch, nullable],
    result: chatSettingsView,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:set:v2',
    params: [feishuChannel, imChatKey, feishuChatPatch, nullable],
    result: feishuChatView,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:set:v3',
    params: [imChannelV3, imChatKeyV3, chatSettingsPatchV3, nullable, optionalConnectionId],
    result: chatSettingsViewV3,
  },
  {
    ...write,
    channel: 'maker:im-chat-settings:set:v4',
    params: [imChannelV3, imChatKeyV3, chatSettingsPatchV4, nullable, optionalConnectionId],
    result: chatSettingsViewV4,
  },
  {
    ...write,
    channel: 'maker:im-existing-tasks:follow-default',
    params: [object({ sessionIds: { ...list(sessionId), maxItems: 500 } })],
    result: object({ tasks: existingTasks, changed: integer }),
  },
  {
    ...read,
    channel: 'maker:im-existing-tasks:list',
    params: [],
    result: object({ tasks: existingTasks, projectUses: optional(projectUses) }),
  },
  {
    ...write,
    channel: 'telegramBot:set-behavior',
    params: [object({
      emojiReactions: optional(emojiLevel),
      replyQuoteGroup: optional(groupQuoteMode),
      replyQuoteDm: optional(dmQuoteMode),
      groupActivation: optional({ type: 'record', values: activationMode, maxEntries: 500, maxKeyLength: 32 }),
    })],
    result: telegramBehaviorResult,
  },
  {
    ...write,
    channel: 'telegramBot:set-group-activation',
    params: [object({ chatId, mode: activationMode })],
    result: telegramBehaviorResult,
  },
  {
    ...write,
    channel: 'telegramBot:set-persona',
    params: [object({
      botName: optional({ type: 'string', maxLength: 512 }),
      soul: optional({ type: 'string', maxLength: 16_384 }),
      syncProfile: optional(flag),
    })],
    result: telegramPersonaSetResult,
  },
] as const satisfies readonly HostIpcEntry[];
