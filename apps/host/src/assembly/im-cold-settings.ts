import type { TelegramBehaviorConfig } from '@cindy/im';
import type {
  BotImConnectionLane,
  BotImConnectionLanesPayload,
} from '../../../desktop/src/shared/botImConnection.js';
import type { TelegramPersonaConfig } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import type { ImChatRoute, ImChatSettingsList, ImChatSettingsView } from '../../../desktop/src/shared/imChatSettings.js';
import type {
  ImExistingTask,
  ImExistingTasksFollowResult,
  ImExistingTasksView,
  ImProjectUse,
} from '../../../desktop/src/shared/imExistingTasks.js';
import { createImChatSettingsCore } from '../agent/imChatSettingsCore.js';
import { createImExistingTasksCore } from '../agent/imExistingTasksCore.js';
import {
  createImColdSettingsCore,
  type DiscordLifecycleSetResult,
  type TelegramPersonaSetResult,
} from '../agent/imColdSettingsCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireImConnections } from './wiring/im-connections.js';

type Source = ReturnType<typeof wireImConnections>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const required = 'required', optional = 'optional';

const telegramBehaviorFields = {
  result: {
    emojiReactions: required,
    replyQuoteGroup: required,
    replyQuoteDm: required,
    groupActivation: optional,
  } satisfies ResultFields<TelegramBehaviorConfig>,
};

const telegramPersonaSetFields = {
  result: {
    persona: required,
    profileSynced: optional,
  } satisfies ResultFields<TelegramPersonaSetResult>,
  'result.persona': {
    botName: required,
    soul: required,
  } satisfies ResultFields<TelegramPersonaConfig>,
};

const lanesFields = {
  result: {
    connectionId: required,
    lanes: required,
  } satisfies ResultFields<BotImConnectionLanesPayload>,
  'result.lanes[]': {
    sessionId: required,
    kind: required,
    chatId: required,
    threadId: required,
    name: required,
    state: required,
    lastActivityAt: required,
    contextMessageCount: required,
  } satisfies ResultFields<BotImConnectionLane>,
};

type ChatView = ImChatSettingsView;
type LegacyChatView = Omit<ChatView, 'receiveTopicVideos' | 'memberFullAccess'>;

function videoChatView({ memberFullAccess: _access, ...view }: ChatView) {
  return view;
}

function legacyChatView({ receiveTopicVideos: _video, memberFullAccess: _access, ...view }: ChatView): LegacyChatView {
  return view;
}

type ProjectConfig = NonNullable<NonNullable<ChatView['project']>['config']>;
type ChannelProject = NonNullable<ImChatSettingsList['channelProject']>;

const chatRouteFields = {
  agentKind: required,
  model: required,
  providerId: required,
  agentDeviceId: required,
  effort: required,
  modelGroup: optional,
} satisfies ResultFields<ImChatRoute>;
const projectConfigFields = { route: required, permissionMode: required } satisfies ResultFields<ProjectConfig>;

const chatViewTables = (at: string, video = false, access = false): Record<string, Readonly<Record<string, typeof required | typeof optional>>> => ({
  [at]: {
    chatId: required,
    kind: required,
    name: required,
    avatarUrl: required,
    project: required,
    route: required,
    permissionMode: required,
    members: required,
    membersPaused: required,
    memberLimit: optional,
    ...(access ? { memberFullAccess: optional } satisfies ResultFields<Pick<ChatView, 'memberFullAccess'>> : {}),
    ...(video ? { receiveTopicVideos: optional } satisfies ResultFields<Pick<ChatView, 'receiveTopicVideos'>> : {}),
  } satisfies ResultFields<LegacyChatView>,
  ...(access ? {
    [`${at}.memberFullAccess`]: { enabled: required, binding: required } satisfies ResultFields<NonNullable<ChatView['memberFullAccess']>>,
  } : {}),
  [`${at}.project`]: {
    token: required,
    name: required,
    available: required,
    config: required,
  } satisfies ResultFields<NonNullable<ChatView['project']>>,
  [`${at}.project.config`]: projectConfigFields,
  [`${at}.project.config.route`]: chatRouteFields,
  [`${at}.route`]: chatRouteFields,
});

const chatViewFields = chatViewTables('result');

const chatListFields = {
  result: {
    channel: required,
    connected: required,
    source: required,
    listError: required,
    chats: required,
    projects: required,
    channelProject: required,
  } satisfies ResultFields<ImChatSettingsList>,
  ...chatViewTables('result.chats[]'),
  'result.projects[]': {
    token: required,
    name: required,
    permissionMode: required,
  } satisfies ResultFields<ImChatSettingsList['projects'][number]>,
  'result.channelProject': {
    name: required,
    available: required,
    config: required,
  } satisfies ResultFields<ChannelProject>,
  'result.channelProject.config': projectConfigFields,
  'result.channelProject.config.route': chatRouteFields,
};

const existingTaskFields = {
  sessionId: required,
  title: required,
  channel: required,
  personal: required,
  workspace: required,
  followsDefault: required,
} satisfies ResultFields<ImExistingTask>;

export const imColdSettingsFamily = {
  family: 'im-cold-settings',
  ports: { captureImColdSettings: 'lazy' },
  resultFields: {
    'botImConnection:archive-lane': lanesFields,
    'botImConnection:list-lanes': lanesFields,
    'botImConnection:reset-lane': lanesFields,
    'discordBot:set-lifecycle-announcement': {
      result: { ok: required, lifecycleAnnouncement: required } satisfies ResultFields<DiscordLifecycleSetResult>,
    },
    'feishuBot:set-lifecycle-announcement': {
      result: { ok: required } satisfies ResultFields<{ ok: true }>,
    },
    'maker:im-chat-settings:list': chatListFields,
    'maker:im-chat-settings:resume-members': chatViewFields,
    'maker:im-chat-settings:set': chatViewFields,
    'maker:im-chat-settings:list:v2': { ...chatListFields, ...chatViewTables('result.chats[]', true) },
    'maker:im-chat-settings:list:v3': { ...chatListFields, ...chatViewTables('result.chats[]', true, true) },
    'maker:im-chat-settings:resume-members:v2': chatViewTables('result', true),
    'maker:im-chat-settings:resume-members:v3': chatViewTables('result', true, true),
    'maker:im-chat-settings:set:v2': chatViewTables('result', true),
    'maker:im-chat-settings:set:v3': chatViewTables('result', true, true),
    'maker:im-existing-tasks:follow-default': {
      result: { tasks: required, changed: required } satisfies ResultFields<ImExistingTasksFollowResult>,
      'result.tasks[]': existingTaskFields,
    },
    'maker:im-existing-tasks:list': {
      result: { tasks: required, projectUses: optional } satisfies ResultFields<ImExistingTasksView>,
      'result.tasks[]': existingTaskFields,
      'result.projectUses[]': {
        workspace: required, channel: required, scope: required, name: required,
      } satisfies ResultFields<ImProjectUse>,
    },
    'telegramBot:set-behavior': telegramBehaviorFields,
    'telegramBot:set-group-activation': telegramBehaviorFields,
    'telegramBot:set-persona': telegramPersonaSetFields,
  },
  bind(ctx) {
    const core = createImColdSettingsCore();
    const chats = createImChatSettingsCore();
    const existingTasks = createImExistingTasksCore();
    const bind = <T>(run: (scope: ReturnType<Source['captureImColdSettings']>, payload: unknown) => Promise<T>): HostIpcBinding =>
      ([payload], caller) => run(ctx.captureImColdSettings(caller), payload);
    const bindArgs = <T>(run: (scope: ReturnType<Source['captureImColdSettings']>, args: readonly unknown[]) => Promise<T>): HostIpcBinding =>
      (args, caller) => run(ctx.captureImColdSettings(caller), args);
    return {
      'botImConnection:archive-lane': bind((scope, payload) => core.archiveBotImLane(scope, payload)),
      'botImConnection:list-lanes': bind((scope, payload) => core.listBotImLanes(scope, payload)),
      'botImConnection:reset-lane': bind((scope, payload) => core.resetBotImLane(scope, payload)),
      'discordBot:set-lifecycle-announcement': bind((scope, payload) => core.setDiscordLifecycleAnnouncement(scope, payload)),
      'feishuBot:set-lifecycle-announcement': bind((scope, payload) => core.setFeishuLifecycleAnnouncement(scope, payload)),
      'maker:im-chat-settings:list': bindArgs(async (scope, args) => {
        const list = await chats.list(scope, args);
        return list.channel === 'feishu' ? { ...list, chats: list.chats.map(legacyChatView) } : list;
      }),
      'maker:im-chat-settings:resume-members': bindArgs(async (scope, args) =>
        legacyChatView(await chats.resumeMembers(scope, args))),
      'maker:im-chat-settings:set': bindArgs(async (scope, args) => legacyChatView(await chats.set(scope, args))),
      'maker:im-chat-settings:list:v2': bindArgs(async (scope, args) => {
        const list = await chats.list(scope, args);
        return { ...list, chats: list.chats.map(videoChatView) };
      }),
      'maker:im-chat-settings:resume-members:v2': bindArgs(async (scope, args) => videoChatView(await chats.resumeMembers(scope, args))),
      'maker:im-chat-settings:set:v2': bindArgs(async (scope, args) => videoChatView(await chats.set(scope, args))),
      'maker:im-chat-settings:list:v3': bindArgs((scope, args) => chats.list(scope, args)),
      'maker:im-chat-settings:resume-members:v3': bindArgs((scope, args) => chats.resumeMembers(scope, args)),
      'maker:im-chat-settings:set:v3': bindArgs((scope, args) => chats.set(scope, args)),
      'maker:im-existing-tasks:follow-default': bind((scope, payload) => existingTasks.followDefault(scope, payload)),
      'maker:im-existing-tasks:list': bind((scope) => existingTasks.list(scope)),
      'telegramBot:set-behavior': bind((scope, payload) => core.setTelegramBehavior(scope, payload)),
      'telegramBot:set-group-activation': bind((scope, payload) => core.setTelegramGroupActivation(scope, payload)),
      'telegramBot:set-persona': bind((scope, payload) => core.setTelegramPersona(scope, payload)),
    };
  },
} satisfies HostFamilyAssembly;
