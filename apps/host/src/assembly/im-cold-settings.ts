import type { TelegramBehaviorConfig } from '@cindy/im';
import type {
  BotImConnectionLane,
  BotImConnectionLanesPayload,
} from '../../../desktop/src/shared/botImConnection.js';
import type { TelegramPersonaConfig } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import type {
  ImChatCompanionDefaults,
  ImChatRoute,
  ImChatSettingsList,
  ImChatSettingsView,
} from '../../../desktop/src/shared/imChatSettings.js';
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
type V3ChatView = Omit<ChatView, 'inheritedEffort'>;
type LegacyChatView = Omit<V3ChatView, 'receiveTopicVideos' | 'memberPermission' | 'groupActivation'>;
type V2ChatView = Omit<V3ChatView, 'memberPermission' | 'groupActivation'>;
type LegacyChatList = Omit<ImChatSettingsList, 'companionDefaults'>;

function legacyChatView({
  receiveTopicVideos: _video,
  inheritedEffort: _effort,
  memberPermission: _memberPermission,
  groupActivation: _groupActivation,
  ...view
}: ChatView): LegacyChatView {
  return view;
}

function v2ChatView({
  inheritedEffort: _effort,
  memberPermission: _memberPermission,
  groupActivation: _groupActivation,
  ...view
}: ChatView): V2ChatView {
  return view;
}

function v3ChatView({ inheritedEffort: _effort, ...view }: ChatView): V3ChatView {
  return view;
}

function legacyChatList({ companionDefaults: _companion, ...list }: ImChatSettingsList): LegacyChatList {
  return { ...list, chats: list.chats.map(legacyChatView) };
}

function v2ChatList({ companionDefaults: _companion, ...list }: ImChatSettingsList): LegacyChatList {
  return { ...list, chats: list.chats.map(v2ChatView) };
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

const chatViewTables = (
  at: string,
  version: 'v1' | 'v2' | 'v3' | 'v4' = 'v1',
): Record<string, Readonly<Record<string, typeof required | typeof optional>>> => ({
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
    ...(version !== 'v1'
      ? { receiveTopicVideos: optional } satisfies ResultFields<Pick<ChatView, 'receiveTopicVideos'>>
      : {}),
    ...(version === 'v4' ? { inheritedEffort: optional } satisfies ResultFields<Pick<ChatView, 'inheritedEffort'>> : {}),
    ...(version === 'v3' || version === 'v4'
      ? {
          memberPermission: optional,
          groupActivation: optional,
        } satisfies ResultFields<Pick<ChatView, 'memberPermission' | 'groupActivation'>>
      : {}),
  } satisfies ResultFields<LegacyChatView>,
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

const chatViewFields = chatViewTables('result', 'v1');

const chatListFields = {
  result: {
    channel: required,
    connected: required,
    source: required,
    listError: required,
    chats: required,
    projects: required,
    channelProject: required,
  } satisfies ResultFields<LegacyChatList>,
  ...chatViewTables('result.chats[]', 'v1'),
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

const chatListV3Fields = {
  ...chatListFields,
  result: {
    ...chatListFields.result,
    companionDefaults: optional,
  } satisfies ResultFields<ImChatSettingsList>,
  ...chatViewTables('result.chats[]', 'v3'),
  'result.companionDefaults': {
    botId: required,
    name: required,
    route: required,
    permissionMode: required,
  } satisfies ResultFields<ImChatCompanionDefaults>,
  'result.companionDefaults.route': chatRouteFields,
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
    'maker:im-chat-settings:list:v2': { ...chatListFields, ...chatViewTables('result.chats[]', 'v2') },
    'maker:im-chat-settings:resume-members:v2': chatViewTables('result', 'v2'),
    'maker:im-chat-settings:set:v2': chatViewTables('result', 'v2'),
    'maker:im-chat-settings:list:v3': chatListV3Fields,
    'maker:im-chat-settings:list:v4': { ...chatListV3Fields, ...chatViewTables('result.chats[]', 'v4') },
    'maker:im-chat-settings:resume-members:v4': chatViewTables('result', 'v4'),
    'maker:im-chat-settings:set:v4': chatViewTables('result', 'v4'),
    'maker:im-chat-settings:resume-members:v3': chatViewTables('result', 'v3'),
    'maker:im-chat-settings:set:v3': chatViewTables('result', 'v3'),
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
      'maker:im-chat-settings:list': bindArgs(async (scope, args) =>
        legacyChatList(await chats.list(scope, args))),
      'maker:im-chat-settings:resume-members': bindArgs(async (scope, args) =>
        legacyChatView(await chats.resumeMembers(scope, args))),
      'maker:im-chat-settings:set': bindArgs(async (scope, args) => legacyChatView(await chats.set(scope, args))),
      'maker:im-chat-settings:list:v2': bindArgs(async (scope, args) =>
        v2ChatList(await chats.list(scope, args))),
      'maker:im-chat-settings:resume-members:v2': bindArgs(async (scope, args) =>
        v2ChatView(await chats.resumeMembers(scope, args))),
      'maker:im-chat-settings:set:v2': bindArgs(async (scope, args) => v2ChatView(await chats.set(scope, args))),
      'maker:im-chat-settings:list:v3': bindArgs(async (scope, args) => {
        const list = await chats.list(scope, args);
        return { ...list, chats: list.chats.map(v3ChatView) };
      }),
      'maker:im-chat-settings:resume-members:v3': bindArgs(async (scope, args) => v3ChatView(await chats.resumeMembers(scope, args))),
      'maker:im-chat-settings:set:v3': bindArgs(async (scope, args) => v3ChatView(await chats.set(scope, args))),
      'maker:im-chat-settings:list:v4': bindArgs((scope, args) => chats.list(scope, args)),
      'maker:im-chat-settings:resume-members:v4': bindArgs((scope, args) => chats.resumeMembers(scope, args)),
      'maker:im-chat-settings:set:v4': bindArgs((scope, args) => chats.set(scope, args)),
      'maker:im-existing-tasks:follow-default': bind((scope, payload) => existingTasks.followDefault(scope, payload)),
      'maker:im-existing-tasks:list': bind((scope) => existingTasks.list(scope)),
      'telegramBot:set-behavior': bind((scope, payload) => core.setTelegramBehavior(scope, payload)),
      'telegramBot:set-group-activation': bind((scope, payload) => core.setTelegramGroupActivation(scope, payload)),
      'telegramBot:set-persona': bind((scope, payload) => core.setTelegramPersona(scope, payload)),
    };
  },
} satisfies HostFamilyAssembly;
