import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const string = { type: 'string' } as const;
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const nullable = { ...string, nullable: true } as const;
const nullable64 = { type: 'string', maxLength: 64, nullable: true } as const;
const nullable128 = { type: 'string', maxLength: 128, nullable: true } as const;
const nullableBot = { ...text, nullable: true } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });

const native = {
  audience: ['local'],
  nativeOnly: true,
  documentScope: 'connection',
  contractVersion: 1,
  sender: 'trusted-app-renderer',
} as const;

const write = { ...native, access: 'write' } as const;
const read = { ...native, access: 'read' } as const;

const provider = choice('telegram', 'x', 'feishu', 'discord', 'wecom');
const openableProvider = choice('telegram', 'x', 'feishu', 'discord');
const openAction = choice('connect', 'provider', 'add-to-group');
const connection = choice('disabled', 'connecting', 'connected', 'standby', 'error');
const bindingStates = ['none', 'pending', 'confirmed', 'denied', 'expired', 'failed', 'revoked'];
const binding = object({
  workingDevice: optional(object({ name: nullable, isCurrent: flag })),
  provider: choice(...provider.enum, 'slack'),
  state: choice(...bindingStates, 'awaiting_confirmation', 'superseded'),
  attemptId: nullable,
  bindingId: nullable,
  principalId: nullable,
  principalName: nullable,
  tenantKey: optional(nullable),
  tenantName: optional(nullable),
  scopeId: nullable,
  scopeName: nullable,
  connectUrl: nullable,
  bindCode: nullable,
  expiresAt: { type: 'number', nullable: true },
  reason: nullable,
  remediationUrl: nullable,
  actions: list(string),
});
const lane = object({
  applications: optional(list(object({
    appId: string,
    brand: choice('feishu', 'lark'),
    appType: choice('self_built', 'store'),
    botName: nullable,
    organization: nullable,
    tenantName: optional(nullable),
  }))),
  companionBotId: optional(nullable),
  enabled: flag,
  url: string,
  status: connection,
  lastError: nullable,
  available: flag,
  capabilityPending: flag,
  behaviorAvailable: optional(flag),
  binding: { ...binding, nullable: true },
  bindings: optional(list(binding)),
  multiBindAvailable: optional(flag),
  defaultWorkspace: nullable,
});
const slackUser = { slackUserName: nullable, teamName: nullable };
const pending = { message: nullable, authorizeUrl: nullable, reason: nullable, installUrl: nullable };
const hookResult = object({
  hook: object({
    enabled: flag,
    companionBotId: optional(nullable),
    lifecycleAnnouncement: flag,
    url: string,
    workspaces: { type: 'record', values: string },
    status: connection,
    lastError: nullable,
    binding: { ...object({ state: choice(...bindingStates), slackUserId: nullable, ...slackUser, ...pending }), nullable: true },
    bindings: list(object({ ...slackUser, teamId: string, slackUserId: string, displaced: flag, communicationsEnabled: optional(flag) })),
    pendingBind: {
      ...object({
        purpose: optional(choice('communications')),
        state: choice('pending', 'denied', 'expired', 'failed'),
        ...pending,
        teamId: nullable,
        intent: choice('add', 'rebind'),
      }),
      nullable: true,
    },
    serverMultiTeam: flag,
    serverSlackCommunications: optional(flag),
    telegram: lane,
    x: lane,
    feishu: lane,
    discord: lane,
    wecom: lane,
  }),
});

const feishuRegistrationBeginResult = object({
  ok: flag,
  deviceCode: optional(string),
  userCode: optional(string),
  verificationUrl: optional(string),
  expiresIn: optional(integer),
  interval: optional(integer),
  runId: optional(integer),
  error: optional(string),
});

const okResult = object({ ok: { ...flag, literal: true } });

const optionalRunIdParam: HostIpcSchema = {
  ...object({ runId: optional(integer) }),
  optional: true,
  nullable: true,
  encodeUndefinedAsNull: true,
};

const providerOpenActionResult = object({
  ok: { ...flag, literal: true },
  provider: openableProvider,
  action: openAction,
  url: { type: 'string', nonBlank: true, maxLength: 4096 },
});

const telegramBehaviorResult = object({
  behavior: object({
    bound: flag,
    bindingId: string,
    emojiReactions: choice('off', 'minimal', 'expressive'),
    replyQuoteDm: choice('off', 'first'),
    replyQuoteGroup: choice('off', 'first', 'all'),
    groupActivation: { type: 'record', values: choice('always') },
  }),
});

const workspacePrefsRow = object({
  workspace: string,
  model: nullable,
  effort: nullable,
  agentKind: nullable,
  permissionMode: nullable,
  teamId: optional(nullable),
});

const sharedPrefsResult = object({
  prefs: object({
    prefs: list(workspacePrefsRow),
  }),
});

const sourceChannelKey = 'channel' as const;

const workspaceProviderSourceRow = object({
  agentDeviceId: optional(nullable),
  [sourceChannelKey]: choice('slack', 'telegram', 'x', 'feishu', 'shared'),
  teamId: nullable,
  workspace: string,
  providerId: string,
  modelGroup: optional(string),
});

const workspaceProviderSourceResult = object({
  entries: list(workspaceProviderSourceRow),
});

export const WAVE4_IM_WINDOW_REGISTRATION_IPC = [
  {
    ...write,
    channel: 'feishuBot:registration-begin',
    timeoutMs: 60_000,
    awaitsAcceptedWork: true,
    params: [object({ service: choice('feishu', 'lark') })],
    result: feishuRegistrationBeginResult,
  },
  {
    ...write,
    channel: 'feishuBot:registration-cancel',
    params: [optionalRunIdParam],
    result: okResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:provider-open-action',
    params: [object({ provider, action: openAction, scopeId: optional(text) })],
    result: providerOpenActionResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:set-lifecycle-announcement',
    params: [object({ enabled: flag })],
    result: hookResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:set-slack-communications',
    params: [object({ teamId: { ...text, maxLength: 128 }, enabled: flag })],
    result: hookResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:set-x-companion',
    params: [object({ botId: nullableBot, expectedBotId: nullableBot })],
    result: hookResult,
  },
  {
    ...read,
    channel: 'maker:hook-control:shared-prefs-get',
    params: [],
    result: sharedPrefsResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:shared-prefs-set',
    params: [object({
      workspace: { ...text, maxLength: 32 },
      patch: object({
        model: optional(nullable128),
        effort: optional(nullable128),
        agentKind: optional(nullable128),
        permissionMode: optional(nullable128),
      }),
    })],
    result: sharedPrefsResult,
  },
  {
    ...read,
    channel: 'maker:hook-control:telegram-behavior-get',
    params: [object({ bindingId: text })],
    result: telegramBehaviorResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:telegram-behavior-set',
    params: [object({
      bindingId: text,
      patch: object({
        emojiReactions: optional(choice('off', 'minimal', 'expressive')),
        replyQuoteDm: optional(choice('off', 'first')),
        replyQuoteGroup: optional(choice('off', 'first', 'all')),
      }),
    })],
    result: telegramBehaviorResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:telegram-group-activation-set',
    params: [object({
      bindingId: text,
      chatId: { ...text, maxLength: 32 },
      mode: choice('mention', 'always'),
    })],
    result: telegramBehaviorResult,
  },
  {
    ...read,
    channel: 'maker:hook-control:workspace-provider-source-get',
    params: [],
    result: workspaceProviderSourceResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:workspace-provider-source-set',
    params: [object({
      [sourceChannelKey]: choice('slack', 'telegram', 'x', 'feishu', 'shared'),
      workspace: { ...text, maxLength: 32 },
      teamId: optional(nullable64),
      providerId: optional(nullable128),
      agentDeviceId: optional(nullable128),
      modelGroup: optional(nullable128),
    })],
    result: workspaceProviderSourceResult,
  },
] as const satisfies readonly HostIpcEntry[];
