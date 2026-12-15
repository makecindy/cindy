import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'read',
  nativeOnly: true,
  documentScope: 'connection',
} as const;
const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 256 } as const;
const connectionId = { ...text, nonBlank: true, maxLength: 32 } as const;
const groupUuid = { ...text, nonBlank: true, maxLength: 64 } as const;
const nullableText = { ...text, nullable: true } as const;
const optionalText = { ...text, optional: true } as const;
const optionalNullableText = { ...text, optional: true, nullable: true } as const;
const flag = { type: 'boolean' } as const;
const optionalFlag = { ...flag, optional: true } as const;
const count = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ ...text, enum: values } as const);
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);

const iMessageConfig = object({
  serverUrl: text,
  ownerAddress: text,
  listenHost: text,
  listenPort: count,
  chatGuids: array(text),
  groupAliases: { ...array(text), optional: true },
  mentionAddress: optionalText,
  selfAccountAddresses: { type: 'record', values: text, optional: true },
});

const modelRoute = {
  ...object({
    agentKind: choice('claude-code', 'codex', 'pi', 'acp'),
    model: text,
    providerId: optionalNullableText,
    effort: optionalNullableText,
    fastMode: optionalFlag,
    modelGroup: optionalNullableText,
    agentDeviceId: optionalNullableText,
  }),
  nullable: true,
} as const;

const groupBotSettingsEntry = object({
  settings: object({
    projectMode: choice('follow', 'project', 'none'),
    projectDir: nullableText,
    modelRoute,
    systemPrompt: text,
    allowGuestMemory: flag,
    whoCanAsk: choice('all', 'trusted'),
    trustedMemberIds: array(text),
    guestPermission: choice('chat', 'read-only-project', 'auto', 'same-as-owner'),
    idleGuestLimitEnabled: flag,
    idleGuestLimitMax: count,
  }),
  runtime: object({
    consecutiveGuestReplies: count,
    guestPaused: flag,
    lastOwnerSeq: nullableText,
  }),
});

const officialTelegramBehavior = object({
  behavior: object({
    bound: flag,
    bindingId: text,
    emojiReactions: choice('off', 'minimal', 'expressive'),
    replyQuoteDm: choice('off', 'first'),
    replyQuoteGroup: choice('off', 'first', 'all'),
    groupActivation: { type: 'record', values: choice('always') },
  }),
});

const workspaceProviderSourceEntry = object({
  'channel': choice('slack', 'telegram', 'x', 'feishu', 'shared'),
  teamId: nullableText,
  workspace: text,
  providerId: text,
  agentDeviceId: optionalNullableText,
  modelGroup: optionalNullableText,
});

const personalTelegramBehavior = object({
  emojiReactions: choice('off', 'minimal', 'expressive'),
  replyQuoteGroup: choice('off', 'first', 'all'),
  replyQuoteDm: choice('off', 'first'),
  groupActivation: { type: 'record', values: choice('mention', 'always'), optional: true },
});

const personalTelegramPersona = object({
  botName: text,
  soul: text,
});

const personalTelegramGroups = object({
  groups: array(object({
    chatId: text,
    chatName: nullableText,
    activation: choice('mention', 'always'),
  })),
});

export const ADOPTABLE_READS_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'botImConnection:get-imessage-config', params: [object({ id: connectionId })], result: iMessageConfig },
  { ...read, channel: 'maker:group-bot-settings:list', params: [groupUuid], result: { type: 'record', values: groupBotSettingsEntry } },
  { ...read, channel: 'maker:hook-control:telegram-behavior-get', params: [object({ bindingId: id })], result: officialTelegramBehavior },
  { ...read, channel: 'maker:hook-control:workspace-provider-source-get', params: [], result: object({ entries: array(workspaceProviderSourceEntry) }) },
  { ...read, channel: 'telegramBot:get-behavior', params: [], result: personalTelegramBehavior },
  { ...read, channel: 'telegramBot:get-persona', params: [], result: personalTelegramPersona },
  { ...read, channel: 'telegramBot:list-groups', params: [], result: personalTelegramGroups },
] as const satisfies readonly HostIpcEntry[];
