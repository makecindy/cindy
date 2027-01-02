import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true };
const nullable = { ...text, nullable: true };
const groupChatId = { ...text, nonBlank: true, maxLength: 491 };
const num = { type: 'number' } as const;
const nullableNumber = { ...num, nullable: true };
const flag = { type: 'boolean' } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true } as const);
const channel = choice('telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage');
const feishuService = choice('feishu', 'lark');
const personalChannel = choice('telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'wechat');
const channelProp = (schema: HostIpcSchema) => ({ ['channel']: schema } as const);
const provider = choice('telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap');
const status = choice('disabled', 'connecting', 'connected', 'standby', 'error');
const binding = object({
  provider: choice('slack', ...provider.enum),
  state: choice('none', 'pending', 'awaiting_confirmation', 'confirmed', 'denied', 'expired', 'failed', 'revoked', 'superseded'),
  attemptId: nullable, bindingId: nullable, principalId: nullable, principalName: nullable,
  tenantKey: optional(nullable), tenantName: optional(nullable), scopeId: nullable, scopeName: nullable,
  connectUrl: nullable, bindCode: nullable, expiresAt: { type: 'number', nullable: true }, reason: nullable,
  remediationUrl: nullable, actions: array(text), workingDevice: optional(object({ name: nullable, isCurrent: flag })),
});
const lane = object({
  applications: optional(array(object({ appId: text, brand: choice('feishu', 'lark'), appType: choice('self_built', 'store'),
    botName: nullable, organization: nullable, tenantName: optional(nullable) }))),
  companionBotId: optional(nullable), enabled: flag, url: text, status, lastError: nullable, available: flag,
  capabilityPending: flag, behaviorAvailable: optional(flag), binding: { ...binding, nullable: true },
  bindings: optional(array(binding)), multiBindAvailable: optional(flag), defaultWorkspace: nullable,
  feishuGroupSettingsAvailable: optional(flag),
  feishuGroupSettings: optional({ type: 'record', values: object({
    requireMention: flag, alwaysUseThread: flag, overrides: { type: 'record', values: choice('origin', 'thread') },
  }) }),
});
const result = object({ hook: object({
  enabled: flag, companionBotId: optional(nullable), lifecycleAnnouncement: flag, url: text,
  workspaces: { type: 'record', values: text }, removedProjects: optional({ type: 'record', values: text }), status, lastError: nullable,
  binding: { ...object({ state: choice('none', 'pending', 'confirmed', 'denied', 'expired', 'failed', 'revoked'),
    slackUserId: nullable, slackUserName: nullable, message: nullable, authorizeUrl: nullable, reason: nullable,
    installUrl: nullable, teamName: nullable }), nullable: true },
  bindings: array(object({ teamId: text, teamName: nullable, slackUserId: text, slackUserName: nullable,
    displaced: flag, communicationsEnabled: optional(flag) })),
  pendingBind: { ...object({ purpose: optional(choice('communications')), state: choice('pending', 'denied', 'expired', 'failed'),
    message: nullable, authorizeUrl: nullable, reason: nullable, installUrl: nullable, teamId: nullable,
    intent: choice('add', 'rebind') }), nullable: true },
  serverMultiTeam: flag, serverSlackCommunications: optional(flag), telegram: lane, x: lane, feishu: lane, discord: lane, wecom: lane,
  dingtalk: lane, taptap: lane,
}) });
const feishuReply = object({
  directTopics: { ...flag, literal: true, optional: true },
  progressCard: { ...flag, literal: false, optional: true },
  reactions: { ...flag, literal: false, optional: true },
});
const discordAccess = object({
  channels: array(object({ guildId: text, channelId: text, allowMembers: optional(flag) })),
  guilds: optional(array(object({
    guildId: text, enabled: flag, mode: choice('all', 'selected'), allowMembers: optional(flag),
    savedChannels: optional(array(object({ channelId: text, allowMembers: optional(flag) }))),
  }))),
});
const connectionStatus: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ kind: choice('idle', 'connecting') }),
    object({ kind: choice('connected', 'conflict', 'offline'), appId: text }),
    object({ kind: choice('error'), reason: text, code: optional(text) }),
  ],
};
const connectionHealth = object({
  lastCatchUpAt: nullableNumber, lastWebhookAt: nullableNumber,
  uncertainInputs: num, uncertainSends: num, automationDenied: optional(flag),
});
const connectionView = object({
  id: text, botId: text, channel, createdAt: num,
  service: optional(feishuService),
  botContextId: nullable,
  groupActivation: optional({ type: 'record', values: choice('always') }),
  iMessageGroupRoutes: optional({
    type: 'record',
    values: object({ botId: text, revision: text, authorization: text, replyMode: choice('always', 'mention') }),
  }),
  discordChannelAccess: optional(discordAccess),
  feishuReply: optional(feishuReply),
  archivedTaskRows: optional({ type: 'record', values: num }),
  archivedTaskActivity: optional({ type: 'record', values: object({ messageId: nullable, generation: text }) }),
  health: optional(connectionHealth),
  status: connectionStatus,
  identity: object({ username: nullable, ownerUserId: nullable }),
});
const pluginConnectionView = object({
  id: text, botId: text, pluginId: text, name: text,
  availability: choice('enabled', 'disabled', 'uninstalled'),
  allowGroupPluginTools: optional(flag),
  status: object({ kind: choice('idle', 'connecting', 'connected', 'offline', 'error'), detail: optional(text) }),
  ownerSenderId: optional(text),
  ownerRouteKey: optional(text),
});
const pluginPairingCandidate = object({ label: text, senderId: text, routeKey: text });
const connectionListProps = {
  personalFeishuReply: optional(feishuReply),
  connections: array(connectionView),
  pluginConnections: optional(array(pluginConnectionView)),
  pluginPairingCandidates: optional({ type: 'record', values: array(pluginPairingCandidate) }),
  pluginGroupToolsSupported: optional(flag),
};
const connectionList = object(connectionListProps);
const connectionAddResult = object({ ...connectionListProps, connection: connectionView });
const connectionRemoveResult = object({ ...connectionListProps, archivedSessionIds: array(text) });
const discordChannels = object({
  connectionId: text, accessVersion: optional(num), online: flag,
  guilds: array(object({
    id: text, name: text,
    channels: array(object({
      id: text, name: text,
      permissions: object({ view: flag, send: flag, readHistory: flag, embed: flag, attachFiles: flag, sendInThreads: flag }),
    })),
  })),
  access: discordAccess,
});
const connectionGroups = object({
  connectionId: text,
  groups: array(object({ chatId: text, chatName: nullable, activation: choice('mention', 'always') })),
});
const feishuRegistrationBeginResult = object({
  ok: flag, userCode: optional(text), verificationUrl: optional(text),
  expiresIn: optional(num), runId: optional(num), error: optional(text),
});
const sessionAuthResult = object({
  ok: flag,
  missing: { ...choice('gateway-key', 'agent-oauth', 'provider-key', 'provider-disconnected'), nullable: true },
  agentKind: choice('claude-code', 'codex', 'pi', 'acp'),
  model: text, providerId: nullable, providerLabel: nullable,
});
const personalChannelState = object({
  ...channelProp(personalChannel), projectDir: nullable, companionBotId: nullable,
  projects: array(object({ dir: text, name: text })),
  projectModel: optional(nullable),
});
const iMessageConfigProps = {
  serverUrl: text, ownerAddress: text, chatGuids: array(text),
  listenHost: text, listenPort: num,
  groupAliases: optional(array(text)), mentionAddress: optional(text),
  selfAccountAddresses: optional({ type: 'record', values: text }),
};
const addInput: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ botId: id, ...channelProp(choice('imessage')), ...iMessageConfigProps, password: text }),
    object({ botId: id, ...channelProp(choice('telegram')), token: text, ownerUserId: text }),
    object({ botId: id, ...channelProp(choice('feishu')), appId: text, appSecret: text, service: optional(feishuService) }),
    object({ botId: id, ...channelProp(choice('wecom')), wecomBotId: text, secret: text }),
    object({ botId: id, ...channelProp(choice('dingtalk')), appKey: text, appSecret: text }),
    object({ botId: id, ...channelProp(choice('discord')), token: text, ownerUserId: text }),
    object({
      botId: id, ...channelProp(choice('plugin')), pluginId: id,
      connectionId: optional(text), allowGroupPluginTools: optional(flag),
      ownerSenderId: optional(text), ownerRouteKey: optional(text),
    }),
  ],
};
const native = { contractVersion: 1, nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', audience: ['local'] } as const;
const change = { ...native, access: 'write', result } as const;
const imMutation = { ...native, access: 'write', timeoutMs: 60_000, awaitsAcceptedWork: true } as const;

export const WAVE4_IM_PAIRING_IPC = [
  { ...imMutation, channel: 'botImConnection:add', params: [addInput], result: connectionAddResult },
  { ...imMutation, channel: 'botImConnection:adopt', params: [object({ botId: id, channel })], result: connectionAddResult },
  { ...imMutation, channel: 'botImConnection:feishu-registration-begin',
    params: [object({ botId: id, service: feishuService })], result: feishuRegistrationBeginResult },
  { ...native, channel: 'botImConnection:feishu-registration-cancel', access: 'write',
    params: [{ ...object({ runId: optional({ type: 'number', integer: true }) }), optional: true, nullable: true, encodeUndefinedAsNull: true }],
    result: object({ ok: { ...flag, literal: true } }) },
  { ...native, channel: 'botImConnection:list', access: 'read', params: [], result: connectionList },
  { ...native, channel: 'botImConnection:list-adoptable', access: 'read', params: [], result: object({
    bots: array(object({ channel,
      identity: nullable, service: optional(choice('feishu', 'lark')) })),
  }) },
  { ...native, channel: 'botImConnection:list-discord-channels', access: 'read', params: [object({ id })], result: discordChannels },
  { ...native, channel: 'botImConnection:list-groups', access: 'read', params: [object({ id })], result: connectionGroups },
  { ...imMutation, channel: 'botImConnection:remove', params: [object({ id })], result: connectionRemoveResult },
  { ...imMutation, channel: 'botImConnection:set-discord-channel-access',
    params: [object({ id, access: discordAccess })], result: discordChannels },
  { ...imMutation, channel: 'botImConnection:set-group-activation',
    params: [object({ id, chatId: groupChatId, mode: choice('mention', 'always') })], result: connectionGroups },
  { ...imMutation, channel: 'botImConnection:update-imessage-config',
    params: [object({ id, config: object({ ...iMessageConfigProps, password: optional(text) }) })], result: connectionList },
  { ...native, channel: 'discordBot:check-session-auth', access: 'read', params: [], result: sessionAuthResult },
  { ...native, channel: 'imPersonalChannel:get', access: 'read', params: [object({ ...channelProp(personalChannel) })], result: personalChannelState },
  { ...imMutation, channel: 'imPersonalChannel:set-companion',
    params: [object({ ...channelProp(personalChannel), companionBotId: optional(nullable) })], result: personalChannelState },
  { ...imMutation, channel: 'imPersonalChannel:set-project',
    params: [object({ ...channelProp(personalChannel), projectDir: optional(nullable) })], result: personalChannelState },
  { ...change, channel: 'maker:hook-control:cancel-pending-bind', params: [] },
  { ...change, channel: 'maker:hook-control:provider-bind-cancel', params: [object({ provider })] },
  { ...change, channel: 'maker:hook-control:provider-bind-confirm', params: [object({ provider, attemptId: id, principalId: id })] },
  { ...change, channel: 'maker:hook-control:provider-bind-select', params: [object({ provider, bindingId: optional(id) })] },
  { ...change, channel: 'maker:hook-control:provider-bind-start', params: [object({ provider, scopeId: optional(id) })] },
  { ...native, channel: 'maker:hook-control:telegram-groups-list', access: 'read', params: [object({ bindingId: id })],
    result: object({ groups: array(object({ chatId: text, chatName: nullable, activation: choice('mention', 'always') })) }) },
  { ...native, channel: 'telegramBot:check-session-auth', access: 'read', params: [], result: sessionAuthResult },
] as const satisfies readonly HostIpcEntry[];
