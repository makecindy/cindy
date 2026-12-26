import type {
  BotImAdoptablePersonalBot,
  BotImAdoptablePersonalBotsPayload,
  BotImConnectionAddResult,
  BotImConnectionGroup,
  BotImConnectionGroupsPayload,
  BotImConnectionListPayload,
  BotImConnectionRemoveResult,
  BotImConnectionView,
  BotImDiscordChannelAccess,
  BotImDiscordChannelEntry,
  BotImDiscordChannelsPayload,
  BotImDiscordGuildAccess,
  BotImFeishuRegistrationBeginResult,
  BotImPluginConnectionView,
  BotImPluginPairingCandidate,
  BotImPluginStatus,
  BotImTaskArchiveActivity,
  FeishuReplySettings,
  PersonalChannelState,
} from '../../../desktop/src/shared/botImConnection.js';
import type { ProviderBindingView, ProviderHookView, SlackHookView } from '../../../desktop/src/shared/hookControlIpc.js';
import type { TelegramGroupActivationView } from '../../../desktop/src/main/hook-control/groupWindow.js';
import type { ImSessionAuthCheckResult } from '../../../desktop/src/main/im/imSessionAuthCore.js';
import {
  PERSONAL_IM_CONNECTION_CHANNELS,
  PERSONAL_IM_PUSH_CHANNELS,
  type PersonalImConnectionChannel,
} from '../agent/wave4/personalImConnectionsCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const required = 'required', optional = 'optional';

const binding = {
  workingDevice: optional, provider: required, state: required, attemptId: required, bindingId: required,
  principalId: required, principalName: required, tenantKey: optional, tenantName: optional, scopeId: required,
  scopeName: required, connectUrl: required, bindCode: required, expiresAt: required, reason: required,
  remediationUrl: required, actions: required,
} satisfies ResultFields<ProviderBindingView>;

function lane(key: string) {
  const device = { name: required, isCurrent: required } satisfies ResultFields<NonNullable<ProviderBindingView['workingDevice']>>;
  return {
    [key]: {
      applications: optional, companionBotId: optional, enabled: required, url: required, status: required,
      lastError: required, available: required, capabilityPending: required, behaviorAvailable: optional,
      binding: required, bindings: optional, multiBindAvailable: optional, defaultWorkspace: required,
      feishuGroupSettingsAvailable: optional, feishuGroupSettings: optional,
    } satisfies ResultFields<ProviderHookView>,
    [key + '.applications[]']: { appId: required, brand: required, appType: required, botName: required,
      organization: required, tenantName: optional } satisfies ResultFields<NonNullable<ProviderHookView['applications']>[number]>,
    [key + '.binding']: binding, [key + '.bindings[]']: binding,
    [key + '.binding.workingDevice']: device, [key + '.bindings[].workingDevice']: device,
    [key + '.feishuGroupSettings[*]']: { requireMention: required, alwaysUseThread: required, overrides: required },
  };
}

const hook = {
  result: { hook: required },
  'result.hook': {
    enabled: required, companionBotId: optional, lifecycleAnnouncement: required, url: required,
    workspaces: required, status: required, lastError: required, binding: required, bindings: required,
    pendingBind: required, serverMultiTeam: required, serverSlackCommunications: optional,
    telegram: required, x: required, feishu: required, discord: required, wecom: required, dingtalk: required,
  } satisfies ResultFields<SlackHookView>,
  'result.hook.binding': { state: required, slackUserId: required, slackUserName: required, message: required,
    authorizeUrl: required, reason: required, installUrl: required, teamName: required } satisfies ResultFields<NonNullable<SlackHookView['binding']>>,
  'result.hook.bindings[]': { teamId: required, teamName: required, slackUserId: required, slackUserName: required,
    displaced: required, communicationsEnabled: optional } satisfies ResultFields<SlackHookView['bindings'][number]>,
  'result.hook.pendingBind': { purpose: optional, state: required, message: required, authorizeUrl: required,
    reason: required, installUrl: required, teamId: required, intent: required } satisfies ResultFields<NonNullable<SlackHookView['pendingBind']>>,
  ...lane('result.hook.telegram'), ...lane('result.hook.x'), ...lane('result.hook.feishu'), ...lane('result.hook.discord'),
  ...lane('result.hook.wecom'), ...lane('result.hook.dingtalk'),
} as const;

const feishuReplyFields = {
  progressCard: optional,
  reactions: optional,
} satisfies ResultFields<FeishuReplySettings>;

function discordAccessFields(prefix: string) {
  return {
    [prefix]: { channels: required, guilds: optional } satisfies ResultFields<BotImDiscordChannelAccess>,
    [prefix + '.channels[]']: { guildId: required, channelId: required, allowMembers: optional } satisfies ResultFields<BotImDiscordChannelEntry>,
    [prefix + '.guilds[]']: {
      guildId: required, enabled: required, mode: required, allowMembers: optional, savedChannels: optional,
    } satisfies ResultFields<BotImDiscordGuildAccess>,
    [prefix + '.guilds[].savedChannels[]']: {
      channelId: required, allowMembers: optional,
    } satisfies ResultFields<NonNullable<BotImDiscordGuildAccess['savedChannels']>[number]>,
  };
}

function connectionViewFields(prefix: string) {
  return {
    [prefix]: {
      id: required, botId: required, channel: required, createdAt: required, service: optional,
      botContextId: required, groupActivation: optional, iMessageGroupRoutes: optional,
      discordChannelAccess: optional, feishuReply: optional, archivedTaskRows: optional,
      archivedTaskActivity: optional, health: optional, status: required, identity: required,
    } satisfies ResultFields<BotImConnectionView>,
    [prefix + '.iMessageGroupRoutes[*]']: {
      botId: required, revision: required, authorization: required, replyMode: required,
    } satisfies ResultFields<NonNullable<BotImConnectionView['iMessageGroupRoutes']>[string]>,
    ...discordAccessFields(prefix + '.discordChannelAccess'),
    [prefix + '.feishuReply']: feishuReplyFields,
    [prefix + '.archivedTaskActivity[*]']: {
      messageId: required, generation: required,
    } satisfies ResultFields<BotImTaskArchiveActivity>,
    [prefix + '.health']: {
      lastCatchUpAt: required, lastWebhookAt: required, uncertainInputs: required, uncertainSends: required, automationDenied: optional, capabilities: optional,
    } satisfies ResultFields<NonNullable<BotImConnectionView['health']>>,
    [prefix + '.health.capabilities']: {
      privateApi: required, helperConnected: required, enhanced: required,
    } satisfies ResultFields<NonNullable<NonNullable<BotImConnectionView['health']>['capabilities']>>,
    [prefix + '.status|0']: { kind: required } satisfies ResultFields<{ kind: 'idle' | 'connecting' }>,
    [prefix + '.status|1']: { kind: required, appId: required } satisfies ResultFields<{ kind: 'connected' | 'conflict' | 'offline'; appId: string }>,
    [prefix + '.status|2']: { kind: required, reason: required, code: optional } satisfies ResultFields<{ kind: 'error'; reason: string; code?: string }>,
    [prefix + '.identity']: { username: required, ownerUserId: required } satisfies ResultFields<BotImConnectionView['identity']>,
  };
}

const connectionListFields = {
  result: {
    personalFeishuReply: optional, connections: required, pluginConnections: optional,
    pluginPairingCandidates: optional, pluginGroupToolsSupported: optional,
  } satisfies ResultFields<BotImConnectionListPayload>,
  'result.personalFeishuReply': feishuReplyFields,
  ...connectionViewFields('result.connections[]'),
  'result.pluginConnections[]': {
    id: required, botId: required, pluginId: required, name: required, availability: required,
    allowGroupPluginTools: optional, status: required, ownerSenderId: optional, ownerRouteKey: optional,
  } satisfies ResultFields<BotImPluginConnectionView>,
  'result.pluginConnections[].status': { kind: required, detail: optional } satisfies ResultFields<BotImPluginStatus>,
  'result.pluginPairingCandidates[*][]': {
    label: required, senderId: required, routeKey: required,
  } satisfies ResultFields<BotImPluginPairingCandidate>,
} as const;

const connectionAddFields = {
  ...connectionListFields,
  result: { ...connectionListFields.result, connection: required } satisfies ResultFields<BotImConnectionAddResult>,
  ...connectionViewFields('result.connection'),
} as const;

const connectionRemoveFields = {
  ...connectionListFields,
  result: { ...connectionListFields.result, archivedSessionIds: required } satisfies ResultFields<BotImConnectionRemoveResult>,
} as const;

const discordChannelsFields = {
  result: {
    connectionId: required, accessVersion: optional, online: required, guilds: required, access: required,
  } satisfies ResultFields<BotImDiscordChannelsPayload>,
  'result.guilds[]': {
    id: required, name: required, channels: required,
  } satisfies ResultFields<BotImDiscordChannelsPayload['guilds'][number]>,
  'result.guilds[].channels[]': {
    id: required, name: required, permissions: required,
  } satisfies ResultFields<BotImDiscordChannelsPayload['guilds'][number]['channels'][number]>,
  'result.guilds[].channels[].permissions': {
    view: required, send: required, readHistory: required, embed: required, attachFiles: required, sendInThreads: required,
  } satisfies ResultFields<BotImDiscordChannelsPayload['guilds'][number]['channels'][number]['permissions']>,
  ...discordAccessFields('result.access'),
} as const;

const connectionGroupsFields = {
  result: { connectionId: required, groups: required } satisfies ResultFields<BotImConnectionGroupsPayload>,
  'result.groups[]': { chatId: required, chatName: required, activation: required } satisfies ResultFields<BotImConnectionGroup>,
} as const;

const feishuRegistrationBeginFields = {
  result: {
    ok: required, userCode: optional, verificationUrl: optional, expiresIn: optional, runId: optional, error: optional,
  } satisfies ResultFields<BotImFeishuRegistrationBeginResult>,
} as const;

const sessionAuthFields = {
  result: {
    ok: required, missing: required, agentKind: required, model: required, providerId: required, providerLabel: required,
  } satisfies ResultFields<ImSessionAuthCheckResult>,
} as const;

const personalChannelFields = {
  result: {
    channel: required, projectDir: required, companionBotId: required, projects: required, projectModel: optional,
  } satisfies ResultFields<PersonalChannelState>,
  'result.projects[]': { dir: required, name: required } satisfies ResultFields<PersonalChannelState['projects'][number]>,
} as const;

const pairingChannels = [
  'botImConnection:list-adoptable',
  'maker:hook-control:cancel-pending-bind',
  'maker:hook-control:provider-bind-cancel',
  'maker:hook-control:provider-bind-select',
  'maker:hook-control:provider-bind-start',
  'maker:hook-control:telegram-groups-list',
] as const;

type PairingChannel = (typeof pairingChannels)[number];

const resultFields = {
  'botImConnection:add': connectionAddFields,
  'botImConnection:adopt': connectionAddFields,
  'botImConnection:feishu-registration-begin': feishuRegistrationBeginFields,
  'botImConnection:feishu-registration-cancel': { result: { ok: required } satisfies ResultFields<{ ok: true }> },
  'botImConnection:list': connectionListFields,
  'botImConnection:list-adoptable': {
    result: { bots: required } satisfies ResultFields<BotImAdoptablePersonalBotsPayload>,
    'result.bots[]': { channel: required, identity: required, service: optional } satisfies ResultFields<BotImAdoptablePersonalBot>,
  },
  'botImConnection:list-discord-channels': discordChannelsFields,
  'botImConnection:list-groups': connectionGroupsFields,
  'botImConnection:remove': connectionRemoveFields,
  'botImConnection:set-discord-channel-access': discordChannelsFields,
  'botImConnection:set-group-activation': connectionGroupsFields,
  'botImConnection:update-imessage-config': connectionListFields,
  'discordBot:check-session-auth': sessionAuthFields,
  'imPersonalChannel:get': personalChannelFields,
  'imPersonalChannel:set-companion': personalChannelFields,
  'imPersonalChannel:set-project': personalChannelFields,
  'maker:hook-control:cancel-pending-bind': hook,
  'maker:hook-control:provider-bind-cancel': hook,
  'maker:hook-control:provider-bind-select': hook,
  'maker:hook-control:provider-bind-start': hook,
  'maker:hook-control:telegram-groups-list': {
    result: { groups: required },
    'result.groups[]': { chatId: required, chatName: required, activation: required } satisfies ResultFields<TelegramGroupActivationView>,
  },
  'telegramBot:check-session-auth': sessionAuthFields,
} as const;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureImPairing: (request: HostIpcHandlerContext, channel: PairingChannel) => (args: readonly unknown[]) => Promise<unknown>;
    readonly capturePersonalImConnection: (request: HostIpcHandlerContext, channel: PersonalImConnectionChannel) => (args: readonly unknown[]) => Promise<unknown>;
  }
}

export const wave4ImPairingFamily = {
  family: 'wave4-im-pairing',
  ports: { captureImPairing: 'lazy', capturePersonalImConnection: 'lazy' },
  nativeOwnerPushChannels: PERSONAL_IM_PUSH_CHANNELS,
  resultFields,
  bind(ctx) {
    const bindPairing = (name: PairingChannel): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.captureImPairing(request, name)(args);
    };
    const bindPersonal = (name: PersonalImConnectionChannel): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.capturePersonalImConnection(request, name)(args);
    };
    return Object.fromEntries([
      ...pairingChannels.map(name => [name, bindPairing(name)] as const),
      ...PERSONAL_IM_CONNECTION_CHANNELS.map(name => [name, bindPersonal(name)] as const),
    ]);
  },
} satisfies HostFamilyAssembly;
