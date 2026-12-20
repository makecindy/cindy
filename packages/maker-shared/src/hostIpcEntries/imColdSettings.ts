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
