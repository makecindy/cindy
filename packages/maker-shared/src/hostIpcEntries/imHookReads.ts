import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const read = {
  audience: ['local'],
  nativeOnly: true,
  documentScope: 'connection',
  contractVersion: 1,
  sender: 'trusted-app-renderer',
  access: 'read',
} as const;

const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const string = { type: 'string' } as const;
const nullable = { ...string, nullable: true } as const;
const flag = { type: 'boolean' } as const;
const count = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const optionalNullable = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true, nullable: true });

const connectionId = { type: 'string', nonBlank: true, maxLength: 32 } as const;
const bindingId = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const groupId = { type: 'string', nonBlank: true, maxLength: 64 } as const;

const emojiLevel = choice('off', 'minimal', 'expressive');
const groupQuoteMode = choice('off', 'first', 'all');
const dmQuoteMode = choice('off', 'first');
const activationMode = choice('mention', 'always');

const iMessageConfig = object({
  serverUrl: string,
  ownerAddress: string,
  listenHost: string,
  listenPort: count,
  chatGuids: list(string),
  groupAliases: optional(list(string)),
  mentionAddress: optional(string),
  selfAccountAddresses: optional({ type: 'record', values: string }),
});

const groupBotSettingsEntry = object({
  settings: object({
    projectMode: choice('follow', 'project', 'none'),
    projectDir: nullable,
    modelRoute: {
      ...object({
        agentKind: choice('claude-code', 'codex', 'pi', 'acp'),
        model: string,
        providerId: optionalNullable(string),
        effort: optionalNullable(string),
        fastMode: optional(flag),
        modelGroup: optionalNullable(string),
        agentDeviceId: optionalNullable(string),
      }),
      nullable: true,
    },
    systemPrompt: string,
    allowGuestMemory: flag,
    whoCanAsk: choice('all', 'trusted'),
    trustedMemberIds: list(string),
    guestPermission: choice('chat', 'read-only-project', 'auto', 'same-as-owner'),
    idleGuestLimitEnabled: flag,
    idleGuestLimitMax: count,
  }),
  runtime: object({
    consecutiveGuestReplies: count,
    guestPaused: flag,
    lastOwnerSeq: nullable,
  }),
});

const officialTelegramBehavior = object({
  behavior: object({
    bound: flag,
    bindingId: string,
    emojiReactions: emojiLevel,
    replyQuoteDm: dmQuoteMode,
    replyQuoteGroup: groupQuoteMode,
    groupActivation: { type: 'record', values: choice('always') },
  }),
});

const workspaceProviderSources = object({
  entries: list(object({
    'channel': choice('slack', 'telegram', 'x', 'feishu', 'shared'),
    teamId: nullable,
    workspace: string,
    providerId: string,
    agentDeviceId: optionalNullable(string),
    modelGroup: optionalNullable(string),
  })),
});

const personalTelegramBehavior = object({
  emojiReactions: emojiLevel,
  replyQuoteGroup: groupQuoteMode,
  replyQuoteDm: dmQuoteMode,
  groupActivation: optional({ type: 'record', values: activationMode }),
});

const personalTelegramGroups = object({
  groups: list(object({
    chatId: string,
    chatName: nullable,
    activation: activationMode,
  })),
});

export const IM_HOOK_READS_IPC = [
  {
    ...read,
    channel: 'botImConnection:get-imessage-config',
    params: [object({ id: connectionId })],
    result: iMessageConfig,
  },
  {
    ...read,
    channel: 'maker:group-bot-settings:list',
    params: [groupId],
    result: { type: 'record', values: groupBotSettingsEntry },
  },
  {
    ...read,
    channel: 'maker:hook-control:telegram-behavior-get',
    params: [object({ bindingId })],
    result: officialTelegramBehavior,
  },
  {
    ...read,
    channel: 'maker:hook-control:workspace-provider-source-get',
    params: [],
    result: workspaceProviderSources,
  },
  {
    ...read,
    channel: 'telegramBot:get-behavior',
    params: [],
    result: personalTelegramBehavior,
  },
  {
    ...read,
    channel: 'telegramBot:get-persona',
    params: [],
    result: object({ botName: string, soul: string }),
  },
  {
    ...read,
    channel: 'telegramBot:list-groups',
    params: [],
    result: personalTelegramGroups,
  },
] as const satisfies readonly HostIpcEntry[];
