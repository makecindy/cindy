import { telegramKind } from '@cindy/im/media';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  decodeDiscordLaneUserId,
  encodeDingTalkLaneUserId,
  encodeFeishuLaneUserId,
  encodeTelegramLaneUserId,
  encodeWecomGroupLane,
  type DingTalkIM,
  type DiscordIM,
  type FeishuIM,
  type TelegramIM,
  type WecomIM,
} from '@cindy/im';
import {
  IM_OUTBOUND_TOOL_DELETE_MESSAGE,
  IM_OUTBOUND_TOOL_EDIT_MESSAGE,
  IM_OUTBOUND_TOOL_LIST_TARGETS,
  IM_OUTBOUND_TOOL_PIN_MESSAGE,
  IM_OUTBOUND_TOOL_READ_MESSAGES,
  IM_OUTBOUND_TOOL_SEND_FILE,
  IM_OUTBOUND_TOOL_SEND_MESSAGE,
  IM_OUTBOUND_TOOL_SEND_POLL,
  IM_OUTBOUND_TOOL_SET_REACTION,
  type ImOutboundDeleteResult,
  type ImOutboundEditResult,
  type ImOutboundListTargetsResult,
  type ImOutboundPinResult,
  type ImOutboundPollResult,
  type ImOutboundReactionResult,
  type ImOutboundReadMessagesResult,
  type ImOutboundSendResult,
} from '@cindy/slack-hook-protocol';

import type { ImOutboundBridge, OfficialImProvider } from '../hook-control/imOutboundBridge.js';
import type { SlackToolBridge } from '../hook-control/slackToolBridge.js';
import type { WechatIM } from '../im/wechat/WechatIM.js';
import { feishuBotGroups } from '../im/feishu/groupList.js';
import {
  DINGTALK_PERSONAL_GROUP_WINDOW,
  WECOM_PERSONAL_GROUP_WINDOW,
  type ChannelGroupRecentMessage,
} from '../im/shared/channelGroupWindow.js';
import { locallyUsedImChats } from '../im/shared/chatSources.js';
import {
  listTelegramKnownGroups,
  readTelegramLocalMessages,
} from '../im/telegram/groupWindow.js';
import {
  encodeImTargetId,
  DINGTALK_OFFICIAL_FORMATTING,
  IM_CHANNEL_FORMATTING,
  officialAttachmentLimit,
  officialChannelFormatting,
  type OutboundFileStream,
  type ImOutboundAdapter,
  type FeishuOutboundPlacement,
  type ImOutboundChannel,
  type ImOutboundChannelStatus,
  type ImOutboundDeleteOutcome,
  type ImOutboundEditOutcome,
  type ImOutboundListResult,
  type ImOutboundPinOutcome,
  type ImOutboundPollOutcome,
  type ImOutboundReactionOutcome,
  type ImOutboundReadMessageItem,
  type ImOutboundReadMessagesOutcome,
  type ImOutboundSendOutcome,
  type ImOutboundTargetCapabilities,
  type ImOutboundTargetEntry,
  type ImOutboundTransport,
  type ParsedImTargetId,
} from './imOutboundMcpServer.js';
import { createSlackImOutboundHelper } from './imOutboundSlackAdapter.js';

export interface ImOutboundPersonalInstances {
  readonly telegram: Pick<TelegramIM,
    | 'botContextId' | 'getStatus' | 'getOwnerUserId' | 'getBotUsername' | 'isKnownOwnMessage'
    | 'sendOutboundMarkdown' | 'sendMedia' | 'sendOutboundPoll' | 'editOutboundMessage'
    | 'deleteOutboundMessage' | 'setOutboundReaction' | 'pinOutboundMessage'>;
  readonly feishu: Pick<FeishuIM,
    | 'getStatus' | 'getBotAppId' | 'getOwnerOpenId' | 'callApi' | 'getMessage' | 'getChatInfo'
    | 'listChatMembers' | 'fetchChatHistoryPage' | 'sendProactiveText' | 'sendFile' | 'patchMarkdownCard'
    | 'recallMessage' | 'addReactionStrict' | 'removeMessageReaction' | 'pinMessage' | 'unpinMessage'>;
  readonly discord: Pick<DiscordIM, 'botContextId' | 'getStatus' | 'getOwnerUserId' | 'captureTools'>;
  readonly wecom: Pick<WecomIM,
    'getStatus' | 'getConfigState' | 'getOwnerUserId' | 'sendText' | 'sendMarkdownText' | 'sendFile'>;
  readonly dingtalk: Pick<DingTalkIM,
    'getStatus' | 'getPublicState' | 'getOwnerUserId' | 'sendText' | 'sendMarkdownText' | 'sendFile'>;
  readonly wechat: Pick<WechatIM, 'getStatus' | 'getMostRecentPeerId' | 'sendText' | 'sendFile'>;
}

export interface ImOutboundAdapterPorts {
  readonly personal: ImOutboundPersonalInstances;
  officialBridge(): ImOutboundBridge | null;
  slackBridge(): SlackToolBridge | null;
  outboundFetch: typeof fetch;
}

const OFFICIAL_PROVIDERS: readonly OfficialImProvider[] = ['telegram', 'feishu', 'discord'];
const PERSONAL_CHANNELS: readonly ImOutboundChannel[] = [
  'telegram',
  'feishu',
  'discord',
  'wecom',
  'dingtalk',
  'wechat',
];

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 1024;
const FEISHU_REACTION_CACHE_MAX = 512;

export function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class PersonalIdempotencyCache {
  private readonly settled = new Map<string, { fingerprint: string; expiresAt: number; outcome: unknown }>();
  private readonly inflight = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();

  constructor(
    private readonly ttlMs = IDEMPOTENCY_TTL_MS,
    private readonly maxEntries = IDEMPOTENCY_MAX_ENTRIES,
  ) {}

  private prune(now: number): void {
    for (const [key, entry] of this.settled) {
      if (entry.expiresAt <= now) this.settled.delete(key);
    }
    while (this.settled.size > this.maxEntries) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }

  async run<T extends { ok: boolean }>(
    key: string,
    fingerprint: string,
    work: () => Promise<T>,
  ): Promise<T | { ok: false; errorCode: 'IDEMPOTENCY_CONFLICT'; error: string }> {
    const now = Date.now();
    this.prune(now);

    const cached = this.settled.get(key);
    if (cached && cached.expiresAt > now) {
      if (cached.fingerprint !== fingerprint) {
        return {
          ok: false,
          errorCode: 'IDEMPOTENCY_CONFLICT',
          error: 'idempotency_key was already used with different request parameters.',
        };
      }
      return cached.outcome as T;
    }

    const pending = this.inflight.get(key);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        return {
          ok: false,
          errorCode: 'IDEMPOTENCY_CONFLICT',
          error: 'idempotency_key is already in flight with different request parameters.',
        };
      }
      return (await pending.promise) as T;
    }

    const promise = work();
    this.inflight.set(key, { fingerprint, promise });
    try {
      const outcome = await promise;
      if (outcome.ok || ('errorCode' in outcome && ['DELIVERY_UNKNOWN', 'CALLER_CHANGED'].includes(String(outcome.errorCode)))) {
        this.settled.set(key, { fingerprint, expiresAt: Date.now() + this.ttlMs, outcome });
        this.prune(Date.now());
      }
      return outcome;
    } finally {
      if (this.inflight.get(key)?.promise === promise) {
        this.inflight.delete(key);
      }
    }
  }
}

function personalSendErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ['CALLER_CHANGED', 'PERMISSION_DENIED', 'DELIVERY_UNKNOWN', 'BOT_NOT_CONNECTED'].includes(code)) return code;
  if (error instanceof Error && ['BOT_NOT_CONNECTED', 'PERMISSION_DENIED'].includes(error.message)) return error.message;
  return 'SEND_FAILED';
}

function assertPersonalWecomTarget(wecomIm: ImOutboundPersonalInstances['wecom'], target: ParsedImTargetId): void {
  if (wecomIm.getStatus().kind !== 'connected' || wecomIm.getConfigState().botId?.trim() !== target.scopeId) {
    throw new Error('BOT_NOT_CONNECTED');
  }
  if (target.kind === 'dm' && wecomIm.getOwnerUserId().trim() !== target.chatId) {
    throw new Error('PERMISSION_DENIED');
  }
}

function assertPersonalDingtalkTarget(dingtalkIm: ImOutboundPersonalInstances['dingtalk'], target: ParsedImTargetId): void {
  if (dingtalkIm.getStatus().kind !== 'connected' || dingtalkIm.getPublicState().appKey?.trim() !== target.scopeId) {
    throw new Error('BOT_NOT_CONNECTED');
  }
  if (target.kind === 'dm' && dingtalkIm.getOwnerUserId().trim() !== target.chatId) {
    throw new Error('PERMISSION_DENIED');
  }
}

function personalDingtalkLane(dingtalkIm: ImOutboundPersonalInstances['dingtalk'], target: ParsedImTargetId): { ok: true; lane: string } | { ok: false; errorCode: 'BOT_NOT_CONNECTED' | 'PERMISSION_DENIED'; error: string } {
  if (dingtalkIm.getStatus().kind !== 'connected' || dingtalkIm.getPublicState().appKey?.trim() !== target.scopeId) {
    return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal DingTalk bot is not connected or identity changed.' };
  }
  if (target.kind !== 'dm') return { ok: true, lane: encodeDingTalkLaneUserId(target.chatId) };
  const ownerId = dingtalkIm.getOwnerUserId().trim();
  if (!ownerId || target.chatId !== ownerId) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal DingTalk bot can only DM its configured owner.' };
  }
  return { ok: true, lane: ownerId };
}

function matchesQuery(entry: ImOutboundTargetEntry, query: string | undefined): boolean {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  const kindHints =
    entry.kind === 'dm'
      ? 'dm direct private 私聊'
      : entry.kind === 'channel'
        ? 'channel server 频道 群'
        : 'group 群';
  const transportHints = entry.transport === 'official' ? 'official 官方' : 'personal 个人';
  const hay = [
    entry.name ?? '',
    entry.chat_id,
    entry.thread_id ?? '',
    entry.channel,
    entry.scope_name ?? '',
    kindHints,
    transportHints,
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function shouldInclude(
  channel: ImOutboundChannel,
  transport: ImOutboundTransport,
  filter: { channel?: ImOutboundChannel; transport?: ImOutboundTransport },
): boolean {
  if (filter.channel && filter.channel !== channel) return false;
  if (filter.transport && filter.transport !== transport) return false;
  return true;
}

function chunkDiscordPlain(text: string, limit = 1900): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit / 2)) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  return chunks;
}

export async function withTempFile<T>(
  bytes: Buffer | OutboundFileStream,
  fileName: string,
  beforeUse: () => void,
  work: (tempPath: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-'));
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const safeBase = path.basename(fileName).replace(/[\r\n\0/\\]/g, '_') || 'attachment';
  const tempPath = path.join(dir, safeBase);
  try {
    if (Buffer.isBuffer(bytes)) {
      await fs.writeFile(tempPath, bytes, { mode: 0o600 });
    } else {
      const reader = bytes.open().getReader();
      async function* chunks() {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
          }
        } finally {
          await reader.cancel();
        }
      }
      await fs.writeFile(tempPath, chunks(), { mode: 0o600, flag: 'wx' });
      bytes.verify();
    }
    beforeUse();
    return await work(tempPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeTargetEntry(
  spec: ParsedImTargetId,
  meta: {
    name: string | null;
    scopeName: string | null;
    capabilities: ImOutboundTargetCapabilities;
  },
): ImOutboundTargetEntry {
  return {
    target_id: encodeImTargetId(spec),
    channel: spec.channel,
    transport: spec.transport,
    kind: spec.kind,
    name: meta.name,
    chat_id: spec.chatId,
    thread_id: spec.threadId,
    scope_id: spec.scopeId,
    scope_name: meta.scopeName,
    can_send_text: meta.capabilities.sendText,
    can_send_file: meta.capabilities.sendFile,
    capabilities: meta.capabilities,
  };
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message.slice(0, 300);
  }
  return fallback;
}

function extractTelegramNativeIdForChat(expectedChatId: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  const sep = trimmed.indexOf('|');
  if (sep <= 0) return null;
  const chatPart = trimmed.slice(0, sep);
  const msgPart = trimmed.slice(sep + 1);
  if (chatPart !== expectedChatId || !/^\d+$/.test(msgPart)) return null;
  return msgPart;
}

function mapLocalGroupMessages(rows: readonly ChannelGroupRecentMessage[]): ImOutboundReadMessageItem[] {
  return rows.map((row) => ({
    messageId: row.messageId,
    senderId: null,
    senderName: row.author || null,
    isBot: row.isBot,
    text: row.text,
    createdAt: row.sentAt || null,
    ...(row.threadId ? { threadId: row.threadId } : {}),
    ...(row.fileNames.length > 0
      ? { attachments: row.fileNames.map((name) => ({ name })) }
      : {}),
  }));
}

function personalTelegramCapabilities(kind: 'dm' | 'group'): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: true,
    deleteMessage: true,
    replyMessage: true,
    reactions: true,
    pinMessage: true,
    readMessages: kind === 'group',
    sendPoll: true,
  };
}

function personalFeishuCapabilities(kind: 'dm' | 'group'): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: true,
    deleteMessage: true,
    replyMessage: true,
    reactions: true,
    pinMessage: true,
    readMessages: kind === 'group',
    sendPoll: false,
  };
}

function personalDiscordCapabilities(): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: true,
    deleteMessage: true,
    replyMessage: true,
    reactions: true,
    pinMessage: true,
    readMessages: true,
    sendPoll: true,
  };
}

function personalWecomCapabilities(kind: 'dm' | 'group'): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: false,
    deleteMessage: false,
    replyMessage: false,
    reactions: false,
    pinMessage: false,
    readMessages: kind === 'group',
    sendPoll: false,
  };
}

function personalDingtalkCapabilities(kind: 'dm' | 'group'): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: false,
    deleteMessage: false,
    replyMessage: false,
    reactions: false,
    pinMessage: false,
    readMessages: kind === 'group',
    sendPoll: false,
  };
}

function personalWechatCapabilities(): ImOutboundTargetCapabilities {
  return {
    sendText: true,
    sendFile: true,
    editMessage: false,
    deleteMessage: false,
    replyMessage: false,
    reactions: false,
    pinMessage: false,
    readMessages: false,
    sendPoll: false,
  };
}

function defaultOfficialCapabilities(
  provider: OfficialImProvider,
  kind: 'dm' | 'group' | 'channel',
  canSendText: boolean,
  canSendFile: boolean,
  serverSupportsV2: boolean,
): ImOutboundTargetCapabilities {
  if (!serverSupportsV2) {
    return {
      sendText: canSendText,
      sendFile: canSendFile,
      editMessage: false,
      deleteMessage: false,
      replyMessage: false,
      reactions: false,
      pinMessage: false,
      readMessages: provider === 'telegram' && kind === 'group',
      sendPoll: false,
    };
  }
  if (provider === 'telegram') {
    return {
      sendText: canSendText,
      sendFile: canSendFile,
      editMessage: true,
      deleteMessage: true,
      replyMessage: true,
      reactions: true,
      pinMessage: true,
      readMessages: kind === 'group',
      sendPoll: true,
    };
  }
  if (provider === 'feishu') {
    return {
      sendText: canSendText,
      sendFile: canSendFile,
      editMessage: true,
      deleteMessage: true,
      replyMessage: true,
      reactions: true,
      pinMessage: true,
      readMessages: true,
      sendPoll: false,
    };
  }
  return {
    sendText: canSendText,
    sendFile: canSendFile,
    editMessage: true,
    deleteMessage: true,
    replyMessage: true,
    reactions: true,
    pinMessage: true,
    readMessages: true,
    sendPoll: true,
  };
}

function feishuPlacementArgs(
  bridge: ImOutboundBridge | null,
  target: ParsedImTargetId,
  { feishuPlacement: placement, threadId, replyToMessageId }: {
    feishuPlacement?: FeishuOutboundPlacement;
    threadId: string | null;
    replyToMessageId?: string;
  },
) {
  if (!placement || threadId || replyToMessageId || target.channel !== 'feishu' ||
    target.kind !== 'group' || target.chatId !== placement.chatId) return {};
  const binding = bridge?.availability().feishu.bindings.find(row => row.bindingId === target.scopeId);
  return binding?.scopeId === placement.appId && binding.principalId === placement.openId
    ? { feishuPlacementRequestId: placement.requestId } : {};
}

export function createImOutboundAdapter(ports: ImOutboundAdapterPorts): ImOutboundAdapter {
  const { personal } = ports;
  const idempotency = new PersonalIdempotencyCache();
  const slackHelper = createSlackImOutboundHelper({ getBridge: () => ports.slackBridge(), outboundFetch: ports.outboundFetch });
  const feishuReactionIds = new Map<string, string>();

  function rememberFeishuReaction(appId: string, messageId: string, emoji: string, reactionId: string): void {
    const key = `${appId}:${messageId}:${emoji}`;
    feishuReactionIds.delete(key);
    feishuReactionIds.set(key, reactionId);
    while (feishuReactionIds.size > FEISHU_REACTION_CACHE_MAX) {
      const oldest = feishuReactionIds.keys().next().value;
      if (oldest === undefined) break;
      feishuReactionIds.delete(oldest);
    }
  }

  function lookupFeishuReaction(appId: string, messageId: string, emoji: string): string | null {
    return feishuReactionIds.get(`${appId}:${messageId}:${emoji}`) ?? null;
  }

  function forgetFeishuReaction(appId: string, messageId: string, reactionId: string): void {
    const prefix = `${appId}:${messageId}:`;
    for (const [key, val] of feishuReactionIds) {
      if (key.startsWith(prefix) && val === reactionId) {
        feishuReactionIds.delete(key);
      }
    }
  }

  async function verifyPersonalFeishuMessageInTarget(
    target: ParsedImTargetId,
    messageId: string,
    requireOwnBotMessage: boolean,
  ): Promise<{ ok: true; msg: Record<string, unknown> } | { ok: false; errorCode: string; error: string }> {
    let msg: Record<string, unknown> | null;
    try {
      msg = await personal.feishu.getMessage(messageId);
    } catch (error) {
      return { ok: false, errorCode: 'NOT_FOUND', error: safeErrorMessage(error, 'Failed to fetch Feishu message.') };
    }
    if (!msg || msg.deleted === true) {
      return { ok: false, errorCode: 'NOT_FOUND', error: 'Target Feishu message was not found or already deleted.' };
    }
    const msgChatId = typeof msg.chat_id === 'string' ? msg.chat_id : '';
    if (target.kind === 'group') {
      if (!msgChatId || msgChatId !== target.chatId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Message does not belong to the target Feishu group.' };
      }
    } else {
      if (!msgChatId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Could not verify Feishu DM chat ownership.' };
      }
      try {
        const chatInfo = await personal.feishu.getChatInfo(msgChatId);
        if (chatInfo.chat_mode !== 'p2p') {
          return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Target DM cannot operate on a Feishu group message.' };
        }
      } catch (error) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: safeErrorMessage(error, 'Failed to verify Feishu DM chat.') };
      }
      try {
        const members = await personal.feishu.listChatMembers(msgChatId);
        if (!members.items.some((m) => m.memberId === target.chatId)) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Feishu DM message does not belong to the configured owner chat.' };
        }
      } catch {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Unable to verify the configured Feishu DM member.' };
      }
    }
    if (requireOwnBotMessage) {
      const sender = msg.sender as { sender_type?: unknown; id?: unknown } | undefined;
      if (
        sender?.sender_type !== 'app' ||
        typeof sender.id !== 'string' ||
        sender.id !== target.scopeId
      ) {
        return { ok: false, errorCode: 'NOT_OWN_MESSAGE', error: 'Can only edit or retract messages sent by this Feishu bot.' };
      }
    }
    return { ok: true, msg };
  }

  function resolvePersonalTelegramLane(
    target: ParsedImTargetId,
    threadId: string | null,
    assertCurrent: () => void,
  ): { ok: true; lane: string; assertTargetCurrent: () => void } | { ok: false; errorCode: string; error: string } {
    const assertTargetCurrent = () => {
      assertCurrent();
      if (personal.telegram.getStatus().kind !== 'connected' || personal.telegram.botContextId !== target.scopeId) {
        throw new Error('BOT_NOT_CONNECTED');
      }
      if (target.kind === 'dm') {
        const currentOwner = personal.telegram.getOwnerUserId().trim();
        if (!currentOwner || target.chatId !== currentOwner) {
          throw new Error('PERMISSION_DENIED');
        }
      }
    };
    if (personal.telegram.getStatus().kind !== 'connected' || personal.telegram.botContextId !== target.scopeId) {
      return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Telegram bot is not connected or identity changed.' };
    }
    const ownerId = personal.telegram.getOwnerUserId().trim();
    if (target.kind === 'dm') {
      if (!ownerId || target.chatId !== ownerId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Telegram bot can only DM its configured owner.' };
      }
      if (threadId) {
        return { ok: false, errorCode: 'INVALID_ARGS', error: 'thread_id is only supported for Telegram group topics.' };
      }
      return { ok: true, lane: ownerId, assertTargetCurrent };
    }
    if (!target.chatId.startsWith('-')) {
      return { ok: false, errorCode: 'INVALID_ARGS', error: 'Telegram group chat_id must start with "-".' };
    }
    return { ok: true, lane: encodeTelegramLaneUserId(target.chatId, threadId), assertTargetCurrent };
  }

  function resolvePersonalFeishuLane(
    target: ParsedImTargetId,
    threadId: string | null,
  ): { ok: true; lane: string; assertBot: () => void } | { ok: false; errorCode: string; error: string } {
    const assertBot = () => {
      if (personal.feishu.getStatus().kind !== 'connected' || personal.feishu.getBotAppId() !== target.scopeId) {
        throw new Error('BOT_NOT_CONNECTED');
      }
      if (target.kind === 'dm') {
        const currentOwner = personal.feishu.getOwnerOpenId()?.trim() || '';
        if (!currentOwner || target.chatId !== currentOwner) {
          throw new Error('PERMISSION_DENIED');
        }
      }
    };
    if (personal.feishu.getStatus().kind !== 'connected' || personal.feishu.getBotAppId() !== target.scopeId) {
      return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Feishu bot is not connected or identity changed.' };
    }
    const ownerOpenId = personal.feishu.getOwnerOpenId()?.trim() || '';
    if (target.kind === 'dm') {
      if (!ownerOpenId || target.chatId !== ownerOpenId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Feishu bot can only DM its configured owner.' };
      }
      return { ok: true, lane: ownerOpenId, assertBot };
    }
    if (!target.chatId.startsWith('oc_')) {
      return { ok: false, errorCode: 'INVALID_ARGS', error: 'Feishu group chat_id must start with "oc_".' };
    }
    return { ok: true, lane: encodeFeishuLaneUserId(target.chatId, threadId), assertBot };
  }

  function resolvePersonalDiscordLane(
    target: ParsedImTargetId,
    threadId: string | null,
  ): { ok: true; laneId: string } | { ok: false; errorCode: string; error: string } {
    if (personal.discord.getStatus().kind !== 'connected' || personal.discord.botContextId !== target.scopeId) {
      return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal Discord bot is not connected or identity changed.' };
    }
    const ownerId = personal.discord.getOwnerUserId().trim();
    if (target.kind === 'dm') {
      if (!ownerId || target.chatId !== ownerId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal Discord bot can only DM its configured owner.' };
      }
      return { ok: true, laneId: ownerId };
    }
    const laneId = threadId ? `g/${target.chatId}/${threadId}` : `g/${target.chatId}`;
    return { ok: true, laneId };
  }

  async function listPersonalTelegram(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.telegram.getStatus();
    const botId = personal.telegram.botContextId;
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'telegram', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.telegram });
      }
      return;
    }
    const botUsername = personal.telegram.getBotUsername();
    const scopeName = botUsername ? `@${botUsername}` : null;
    const ownerId = personal.telegram.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'telegram', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'Telegram DM (本人)', scopeName, capabilities: personalTelegramCapabilities('dm') },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await listTelegramKnownGroups(botId)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
    }
    try {
      for (const row of await locallyUsedImChats('telegram', botId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'telegram', scopeId: botId, kind: 'group', chatId, threadId: null },
          { name, scopeName, capabilities: personalTelegramCapabilities('group') },
        ),
      );
    }
    channels.push({ channel: 'telegram', transport: 'personal', available: true, formatting: IM_CHANNEL_FORMATTING.telegram });
  }

  async function listPersonalFeishu(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    refresh: boolean,
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.feishu.getStatus();
    const appId = personal.feishu.getBotAppId();
    if (status.kind !== 'connected' || !appId) {
      if (explicitFilter || appId) {
        channels.push({ channel: 'feishu', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.feishu });
      }
      return;
    }
    const ownerOpenId = personal.feishu.getOwnerOpenId()?.trim() || '';
    if (ownerOpenId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'feishu', scopeId: appId, kind: 'dm', chatId: ownerOpenId, threadId: null },
          { name: 'Feishu DM (本人)', scopeName: appId, capabilities: personalFeishuCapabilities('dm') },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    let incomplete = false;
    try {
      for (const row of await feishuBotGroups(personal.feishu, appId, refresh)) {
        groups.set(row.chatId, row.name);
      }
    } catch {
      incomplete = true;
    }
    try {
      for (const row of await locallyUsedImChats('feishu', appId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'feishu', scopeId: appId, kind: 'group', chatId, threadId: null },
          { name, scopeName: appId, capabilities: personalFeishuCapabilities('group') },
        ),
      );
    }
    channels.push({
      channel: 'feishu',
      transport: 'personal',
      available: true,
      formatting: IM_CHANNEL_FORMATTING.feishu,
      ...(incomplete ? { incomplete: true, note: 'Failed to refresh full Feishu group list; showing locally known groups.' } : {}),
    });
  }

  async function listPersonalDiscord(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    assertCurrent: () => void,
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.discord.getStatus();
    const botId = personal.discord.botContextId;
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'discord', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.discord });
      }
      return;
    }
    const ownerId = personal.discord.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'discord', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'Discord DM (本人)', scopeName: null, capabilities: personalDiscordCapabilities() },
        ),
      );
    }
    let incomplete = false;
    try {
      const tools = personal.discord.captureTools(undefined, assertCurrent);
      const listed = await tools.listChannels();
      incomplete = listed.incomplete;
      for (const lane of listed.lanes) {
        const decoded = decodeDiscordLaneUserId(lane.laneId);
        if (!decoded) continue;
        targets.push(
          makeTargetEntry(
            {
              transport: 'personal',
              channel: 'discord',
              scopeId: botId,
              kind: 'channel',
              chatId: `${decoded.guildId}/${decoded.channelId}`,
              threadId: decoded.threadId ?? null,
            },
            { name: lane.name, scopeName: null, capabilities: personalDiscordCapabilities() },
          ),
        );
      }
    } catch {
      incomplete = true;
    }
    channels.push({
      channel: 'discord',
      transport: 'personal',
      available: true,
      formatting: IM_CHANNEL_FORMATTING.discord,
      ...(incomplete ? { incomplete: true, note: 'Discord shows connected whitelisted channels/active threads.' } : {}),
    });
  }

  async function listPersonalWecom(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.wecom.getStatus();
    const botId = personal.wecom.getConfigState().botId?.trim() || '';
    if (status.kind !== 'connected' || !botId) {
      if (explicitFilter || botId) {
        channels.push({ channel: 'wecom', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.wecom });
      }
      return;
    }
    const ownerId = personal.wecom.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wecom', scopeId: botId, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'WeCom DM (本人)', scopeName: botId, capabilities: personalWecomCapabilities('dm') },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await WECOM_PERSONAL_GROUP_WINDOW.listKnownGroups(botId)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
    }
    try {
      for (const row of await locallyUsedImChats('wecom', botId)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wecom', scopeId: botId, kind: 'group', chatId, threadId: null },
          { name, scopeName: botId, capabilities: personalWecomCapabilities('group') },
        ),
      );
    }
    channels.push({ channel: 'wecom', transport: 'personal', available: true, formatting: IM_CHANNEL_FORMATTING.wecom });
  }

  async function listPersonalDingtalk(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.dingtalk.getStatus();
    const pub = personal.dingtalk.getPublicState();
    const appKey = pub.appKey?.trim() || '';
    if (status.kind !== 'connected' || !appKey) {
      if (explicitFilter || appKey) {
        channels.push({ channel: 'dingtalk', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.dingtalk });
      }
      return;
    }
    const ownerId = personal.dingtalk.getOwnerUserId().trim();
    if (ownerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'dingtalk', scopeId: appKey, kind: 'dm', chatId: ownerId, threadId: null },
          { name: 'DingTalk DM (本人)', scopeName: appKey, capabilities: personalDingtalkCapabilities('dm') },
        ),
      );
    }
    const groups = new Map<string, string | null>();
    try {
      for (const row of await DINGTALK_PERSONAL_GROUP_WINDOW.listKnownGroups(appKey)) {
        groups.set(row.chatId, row.chatName?.trim() || null);
      }
    } catch {
    }
    try {
      for (const row of await locallyUsedImChats('dingtalk', appKey)) {
        if (!groups.has(row.chatId) || (!groups.get(row.chatId) && row.name)) {
          groups.set(row.chatId, row.name);
        }
      }
    } catch {
    }
    for (const [chatId, name] of groups) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'dingtalk', scopeId: appKey, kind: 'group', chatId, threadId: null },
          { name, scopeName: appKey, capabilities: personalDingtalkCapabilities('group') },
        ),
      );
    }
    channels.push({
      channel: 'dingtalk',
      transport: 'personal',
      available: true,
      formatting: IM_CHANNEL_FORMATTING.dingtalk,
      note: 'Personal DingTalk sends Markdown messages and files (images, videos and other attachments up to 20 MB); sent messages cannot be edited, and group history comes from the local cache.',
    });
  }

  async function listPersonalWechat(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    explicitFilter: boolean,
  ): Promise<void> {
    const status = personal.wechat.getStatus();
    const peerId = (await personal.wechat.getMostRecentPeerId())?.trim() || '';
    if (status.kind !== 'connected') {
      if (explicitFilter || peerId) {
        channels.push({ channel: 'wechat', transport: 'personal', available: false, reason: 'not_connected', formatting: IM_CHANNEL_FORMATTING.wechat });
      }
      return;
    }
    if (peerId) {
      targets.push(
        makeTargetEntry(
          { transport: 'personal', channel: 'wechat', scopeId: 'default', kind: 'dm', chatId: peerId, threadId: null },
          { name: 'WeChat DM (最近联系)', scopeName: null, capabilities: personalWechatCapabilities() },
        ),
      );
    }
    channels.push({
      channel: 'wechat',
      transport: 'personal',
      available: Boolean(peerId),
      formatting: IM_CHANNEL_FORMATTING.wechat,
      ...(!peerId ? { reason: 'no_known_peer', note: 'Send a message to the WeChat bot first to establish a peer.' } : {}),
    });
  }

  async function listOfficialProvider(
    provider: OfficialImProvider,
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    filter: { query?: string; refresh?: boolean },
    explicitFilter: boolean,
  ): Promise<void> {
    const bridge = ports.officialBridge();
    const avail = bridge?.availability()[provider];
    const formatting = officialChannelFormatting(provider, avail?.serverSupportsAttachmentUpload, avail?.attachmentMaxBytes);
    if (!bridge || !avail) {
      if (explicitFilter) {
        channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_initialized', formatting });
      }
      return;
    }

    if (!avail.enabled) {
      if (explicitFilter) {
        channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_enabled', formatting });
      }
      return;
    }
    if (!avail.connected) {
      channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_connected', formatting });
      return;
    }
    if (!avail.bound) {
      channels.push({ channel: provider, transport: 'official', available: false, reason: 'not_bound', formatting });
      return;
    }
    if (!avail.serverSupportsOutbound) {
      channels.push({
        channel: provider,
        transport: 'official',
        available: false,
        reason: 'server_too_old',
        formatting,
        note: `Official ${provider} server does not yet advertise im-outbound-v1.`,
      });
      return;
    }

    const bindingIds = provider === 'feishu' ? avail.bindings.map(binding => binding.bindingId) : [undefined];
    const rawTargets: ImOutboundListTargetsResult['targets'] = [];
    const notes = new Set<string>();
    let succeeded = false;
    let incomplete = false;
    let unavailableReason = 'not_bound';
    for (const bindingId of bindingIds) {
      const res = await bridge.callTool(provider, IM_OUTBOUND_TOOL_LIST_TARGETS, {
        ...(bindingId ? { bindingId } : {}),
        ...(filter.query ? { query: filter.query } : {}),
        ...(filter.refresh ? { refresh: true } : {}),
      });
      if (!res.ok) {
        incomplete = true;
        unavailableReason = res.error.code.toLowerCase();
        notes.add(res.error.message);
        continue;
      }
      succeeded = true;
      const page = (res.result ?? {}) as ImOutboundListTargetsResult;
      if (Array.isArray(page.targets)) rawTargets.push(...page.targets.filter(item => !bindingId || item.bindingId === bindingId));
      incomplete ||= Boolean(page.incomplete);
      if (page.note) notes.add(page.note);
    }
    const note = [...notes].join(' ');
    if (!succeeded) {
      channels.push({ channel: provider, transport: 'official', available: false, reason: unavailableReason,
        formatting, ...(note ? { note } : {}) });
      return;
    }

    const v2 = avail.serverSupportsOutboundV2;

    const localTgNames = new Map<string, string>();
    if (provider === 'telegram' && avail.bindings[0]) {
      try {
        const localGroups = await bridge.listOfficialTelegramLocalGroups(avail.bindings[0].principalId);
        for (const row of localGroups) {
          if (row.chatName?.trim()) localTgNames.set(row.chatId, row.chatName.trim());
        }
      } catch {
      }
    }

    const seen = new Set<string>();
    for (const item of rawTargets) {
      const spec: ParsedImTargetId = {
        transport: 'official',
        channel: provider,
        scopeId: item.bindingId,
        kind: item.kind,
        chatId: item.chatId,
        threadId: item.threadId ?? null,
      };
      const baseCaps =
        v2 && item.capabilities
          ? {
              ...item.capabilities,
              ...(provider === 'telegram' && item.kind === 'group' ? { readMessages: true } : {}),
            }
          : defaultOfficialCapabilities(provider, item.kind, item.canSendText, item.canSendFile, v2);
      const entry = makeTargetEntry(spec, {
        name: item.name ?? localTgNames.get(item.chatId) ?? null,
        scopeName: item.scopeName ?? null,
        capabilities: baseCaps,
      });
      if (!seen.has(entry.target_id)) {
        seen.add(entry.target_id);
        targets.push(entry);
      }
    }

    if (provider === 'telegram' && avail.bindings[0]) {
      const binding = avail.bindings[0];
      for (const [chatId, chatName] of localTgNames) {
        if (!chatId.startsWith('-')) continue;
        const spec: ParsedImTargetId = {
          transport: 'official',
          channel: 'telegram',
          scopeId: binding.bindingId,
          kind: 'group',
          chatId,
          threadId: null,
        };
        const entry = makeTargetEntry(spec, {
          name: chatName,
          scopeName: binding.scopeName,
          capabilities: defaultOfficialCapabilities('telegram', 'group', true, true, v2),
        });
        if (!seen.has(entry.target_id)) {
          seen.add(entry.target_id);
          targets.push(entry);
        }
      }
    }

    channels.push({
      channel: provider,
      transport: 'official',
      available: true,
      formatting,
      ...(incomplete ? { incomplete: true } : {}),
      ...(note
        ? { note }
        : !v2
          ? { note: `Official ${provider} server supports im-outbound-v1 only; edit/delete/react/pin/poll require server upgrade to im-outbound-v2.` }
          : {}),
    });
  }

  function listOfficialWecom(channels: ImOutboundChannelStatus[], explicitFilter: boolean): void {
    const avail = ports.officialBridge()?.availability().wecom;
    if (!avail?.enabled && !explicitFilter) return;
    channels.push({
      channel: 'wecom',
      transport: 'official',
      available: false,
      reason: 'unsupported',
      formatting: officialChannelFormatting('wecom', avail?.serverSupportsAttachmentUpload),
      note: 'The official WeCom organization bot does not support proactive outbound messages yet; replies to the current WeCom conversation are delivered automatically.',
    });
  }

  function listOfficialDingtalk(channels: ImOutboundChannelStatus[], explicitFilter: boolean): void {
    const avail = ports.officialBridge()?.availability().dingtalk;
    if (!avail?.enabled && !explicitFilter) return;
    channels.push({
      channel: 'dingtalk',
      transport: 'official',
      available: false,
      reason: 'unsupported',
      formatting: DINGTALK_OFFICIAL_FORMATTING,
      note: 'The official DingTalk organization bot does not support proactive outbound messages yet; replies to the current DingTalk conversation are delivered automatically as a streaming card, and files from the reply are sent as attachments. Ordinary messages cannot be edited, and group chats only reach the bot when it is @-mentioned.',
    });
  }

  async function callOfficialToolRaw(
    target: ParsedImTargetId,
    tool: string,
    args: Record<string, unknown>,
    assertCurrent: () => void,
    requireV2ForOptions = false,
  ): Promise<{ ok: true; result: unknown } | { ok: false; errorCode: string; error: string; retryable?: boolean }> {
    if (target.channel !== 'telegram' && target.channel !== 'feishu' && target.channel !== 'discord') {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED',
        error: `Official outbound is not supported for channel: ${target.channel}.`,
      };
    }
    const bridge = ports.officialBridge();
    if (!bridge) {
      return {
        ok: false,
        errorCode: 'HOOK_NOT_CONNECTED',
        error: 'Official IM bridge is not initialized.',
      };
    }
    const avail = bridge.availability()[target.channel];
    if (
      requireV2ForOptions &&
      avail.connected &&
      avail.bound &&
      avail.serverSupportsOutbound &&
      !avail.serverSupportsOutboundV2
    ) {
      return {
        ok: false,
        errorCode: 'SERVER_TOO_OLD',
        error: `Official ${target.channel} server does not yet support im-outbound-v2 options (reply/silent/format/as_document).`,
      };
    }
    const res = await bridge.callTool(target.channel, tool, args);
    assertCurrent();
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.error.code,
        error: res.error.message,
        retryable: res.error.code === 'RATE_LIMITED',
      };
    }
    return { ok: true, result: res.result };
  }

  async function sendOfficial(
    target: ParsedImTargetId,
    tool: typeof IM_OUTBOUND_TOOL_SEND_MESSAGE | typeof IM_OUTBOUND_TOOL_SEND_FILE,
    args: Record<string, unknown>,
    assertCurrent: () => void,
    usesV2Options: boolean,
  ): Promise<ImOutboundSendOutcome> {
    const res = await callOfficialToolRaw(target, tool, args, assertCurrent, usesV2Options);
    if (!res.ok) return res;
    const sent = res.result as ImOutboundSendResult;
    return {
      ok: true,
      deliveryState: 'sent',
      messageId: sent.messageId,
      ...(sent.messageIds ? { messageIds: sent.messageIds } : {}),
      target_id: encodeImTargetId(target),
      channel: target.channel,
      transport: 'official',
      ...(sent.attributed !== undefined ? { attributed: sent.attributed } : {}),
      ...(sent.renderedMode ? { renderedMode: sent.renderedMode } : {}),
    };
  }

  async function sendPersonalMessage(
    target: ParsedImTargetId,
    params: {
      text: string;
      threadId: string | null;
      replyToMessageId?: string;
      silent?: boolean;
      format?: 'auto' | 'plain';
      idempotencyKey: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome> {
    const targetId = encodeImTargetId(target);
    const cacheKey = `personal:${target.channel}:${target.scopeId}:send_message:${params.idempotencyKey}`;
    const fingerprint = hashPayload({
      targetId,
      text: params.text,
      threadId: params.threadId,
      replyToMessageId: params.replyToMessageId ?? null,
      silent: params.silent ?? false,
      format: params.format ?? 'auto',
    });
    return idempotency.run(cacheKey, fingerprint, async (): Promise<ImOutboundSendOutcome> => {
      try {
        switch (target.channel) {
          case 'telegram': {
            const resolved = resolvePersonalTelegramLane(target, params.threadId, assertCurrent);
            if (!resolved.ok) return resolved;
            const sent = await personal.telegram.sendOutboundMarkdown(resolved.lane, params.text, {
              assertCurrent: resolved.assertTargetCurrent,
              ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
              ...(params.silent !== undefined ? { disableNotification: params.silent } : {}),
              ...(params.format ? { format: params.format } : {}),
            });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              ...(sent.messageIds.length > 1 ? { messageIds: sent.messageIds } : {}),
              target_id: targetId,
              channel: 'telegram',
              transport: 'personal',
              renderedMode: sent.renderedMode,
            };
          }
          case 'feishu': {
            const resolved = resolvePersonalFeishuLane(target, params.threadId);
            if (!resolved.ok) return resolved;
            const assertTargetCurrent = () => {
              assertCurrent();
              resolved.assertBot();
            };
            if (params.replyToMessageId) {
              const verified = await verifyPersonalFeishuMessageInTarget(target, params.replyToMessageId, false);
              assertTargetCurrent();
              if (!verified.ok) return verified;
            }
            const plain = params.format === 'plain';
            const sent = await personal.feishu.sendProactiveText(resolved.lane, params.text, {
              plain,
              replyToMessageId: params.replyToMessageId,
              assertCurrent: assertTargetCurrent,
            }).catch((error: unknown) => {
              assertTargetCurrent();
              throw error;
            });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'feishu',
              transport: 'personal',
              renderedMode: plain ? 'plain_text' : 'card_v2',
            };
          }
          case 'discord': {
            const resolved = resolvePersonalDiscordLane(target, params.threadId);
            if (!resolved.ok) return resolved;
            const tools = personal.discord.captureTools(undefined, assertCurrent);
            const chunks = chunkDiscordPlain(params.text);
            const messageIds: string[] = [];
            for (let idx = 0; idx < chunks.length; idx += 1) {
              const chunk = chunks[idx]!;
              try {
                const sent = await tools.send(resolved.laneId, chunk, {
                  ...(idx === 0 && params.replyToMessageId ? { replyTo: params.replyToMessageId } : {}),
                  ...(params.silent !== undefined ? { silent: params.silent } : {}),
                });
                messageIds.push(sent.messageId);
              } catch (error) {
                if (messageIds.length > 0) {
                  return {
                    ok: false,
                    errorCode: 'DELIVERY_UNKNOWN',
                    error: 'Discord message delivery was partially interrupted; check the channel before retrying.',
                  };
                }
                throw error;
              }
            }
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: messageIds[0]!,
              ...(messageIds.length > 1 ? { messageIds } : {}),
              target_id: targetId,
              channel: 'discord',
              transport: 'personal',
              renderedMode: 'markdown',
            };
          }
          case 'wecom': {
            if (personal.wecom.getStatus().kind !== 'connected' || personal.wecom.getConfigState().botId?.trim() !== target.scopeId) {
              return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeCom bot is not connected or identity changed.' };
            }
            const ownerId = personal.wecom.getOwnerUserId().trim();
            let lane: string;
            if (target.kind === 'dm') {
              if (!ownerId || target.chatId !== ownerId) {
                return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeCom bot can only DM its configured owner.' };
              }
              lane = ownerId;
            } else {
              lane = encodeWecomGroupLane(target.chatId);
            }
            const assertDelivery = () => {
              assertCurrent();
              assertPersonalWecomTarget(personal.wecom, target);
            };
            const sent =
              params.format === 'plain'
                ? await personal.wecom.sendText(lane, params.text, { assertCurrent: assertDelivery })
                : await personal.wecom.sendMarkdownText(lane, params.text, { assertCurrent: assertDelivery });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'wecom',
              transport: 'personal',
              renderedMode: params.format === 'plain' ? 'plain_text' : 'markdown',
            };
          }
          case 'dingtalk': {
            const resolvedLane = personalDingtalkLane(personal.dingtalk, target);
            if (!resolvedLane.ok) return resolvedLane;
            const { lane } = resolvedLane;
            const assertDelivery = () => {
              assertCurrent();
              assertPersonalDingtalkTarget(personal.dingtalk, target);
            };
            const sent =
              params.format === 'plain'
                ? await personal.dingtalk.sendText(lane, params.text, { assertCurrent: assertDelivery })
                : await personal.dingtalk.sendMarkdownText(lane, params.text, { assertCurrent: assertDelivery });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'dingtalk',
              transport: 'personal',
              renderedMode: params.format === 'plain' ? 'plain_text' : 'markdown',
            };
          }
          case 'wechat': {
            if (personal.wechat.getStatus().kind !== 'connected') {
              return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeChat bot is not connected.' };
            }
            const recentPeer = (await personal.wechat.getMostRecentPeerId())?.trim() || '';
            assertCurrent();
            if (target.kind !== 'dm' || !recentPeer || target.chatId !== recentPeer) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeChat bot can only DM the known active peer.' };
            }
            const sent = await personal.wechat.sendText(target.chatId, params.text, { assertCurrent });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'wechat',
              transport: 'personal',
              renderedMode: 'plain_text',
            };
          }
          case 'slack':
            return { ok: false, errorCode: 'UNSUPPORTED', error: 'Personal Slack transport is not supported; use official Slack.' };
        }
      } catch (error) {
        const errorCode = personalSendErrorCode(error);
        return {
          ok: false,
          errorCode,
          error: safeErrorMessage(error, `Failed to send ${target.channel} message.`),
        };
      }
    });
  }

  async function sendPersonalFile(
    target: ParsedImTargetId,
    params: {
      bytes: Buffer;
      fileStream?: OutboundFileStream;
      fileName: string;
      mimeType: string;
      caption?: string;
      threadId: string | null;
      replyToMessageId?: string;
      asDocument?: boolean;
      silent?: boolean;
      idempotencyKey: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome> {
    const targetId = encodeImTargetId(target);
    const cacheKey = `personal:${target.channel}:${target.scopeId}:send_file:${params.idempotencyKey}`;
    const bytesHash = params.fileStream?.digest ?? createHash('sha256').update(params.bytes).digest('hex');
    const fingerprint = hashPayload({
      targetId,
      fileName: params.fileName,
      mimeType: params.mimeType,
      caption: params.caption ?? null,
      threadId: params.threadId,
      replyToMessageId: params.replyToMessageId ?? null,
      asDocument: params.asDocument ?? false,
      silent: params.silent ?? false,
      bytesHash,
    });
    return idempotency.run(cacheKey, fingerprint, async (): Promise<ImOutboundSendOutcome> => {
      try {
        switch (target.channel) {
          case 'telegram': {
            const resolved = resolvePersonalTelegramLane(target, params.threadId, assertCurrent);
            if (!resolved.ok) return resolved;
            const kind = params.asDocument ? 'document' : telegramKind(params.mimeType, params.bytes);
            const sent = await withTempFile(
              params.bytes,
              params.fileName,
              resolved.assertTargetCurrent,
              (tempPath) => personal.telegram.sendMedia(resolved.lane, {
                assertCurrent: resolved.assertTargetCurrent,
                kind,
                absPath: tempPath,
                ...(params.caption ? { caption: params.caption } : {}),
                ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
                ...(params.silent !== undefined ? { disableNotification: params.silent } : {}),
              }),
            );
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'telegram',
              transport: 'personal',
              ...(params.caption ? { captionDelivered: true } : {}),
            };
          }
          case 'feishu': {
            const resolved = resolvePersonalFeishuLane(target, params.threadId);
            if (!resolved.ok) return resolved;
            const assertTargetCurrent = () => {
              assertCurrent();
              resolved.assertBot();
            };
            if (params.replyToMessageId) {
              const verified = await verifyPersonalFeishuMessageInTarget(target, params.replyToMessageId, false);
              assertTargetCurrent();
              if (!verified.ok) return verified;
            }
            const sent = await withTempFile(
              params.bytes,
              params.fileName,
              assertTargetCurrent,
              async (tempPath) => {
                const res = await personal.feishu.sendFile(resolved.lane, tempPath, params.fileName, {
                  assertCurrent: assertTargetCurrent,
                  ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
                  ...(params.asDocument !== undefined ? { asDocument: params.asDocument } : {}),
                });
                if (!res.ok) {
                  assertTargetCurrent();
                  throw new Error(res.reason ?? 'SEND_FAIL');
                }
                return res;
              },
            );
            let captionDelivered: boolean | undefined;
            let warning: string | undefined;
            if (params.caption) {
              try {
                await personal.feishu.sendProactiveText(resolved.lane, params.caption, {
                  plain: false,
                  replyToMessageId: params.replyToMessageId,
                  assertCurrent: assertTargetCurrent,
                });
                captionDelivered = true;
              } catch {
                captionDelivered = false;
                warning = 'File was delivered, but the follow-up caption failed to send.';
              }
            }
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId ?? 'sent',
              target_id: targetId,
              channel: 'feishu',
              transport: 'personal',
              ...(captionDelivered !== undefined ? { captionDelivered } : {}),
              ...(warning ? { warning } : {}),
            };
          }
          case 'discord': {
            const resolved = resolvePersonalDiscordLane(target, params.threadId);
            if (!resolved.ok) return resolved;
            const tools = personal.discord.captureTools(undefined, assertCurrent);
            const sent = await tools.sendFile(resolved.laneId, params.bytes, params.fileName, {
              ...(params.caption ? { content: params.caption.slice(0, 1900) } : {}),
              ...(params.replyToMessageId ? { replyTo: params.replyToMessageId } : {}),
              ...(params.silent !== undefined ? { silent: params.silent } : {}),
            });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'discord',
              transport: 'personal',
              ...(params.caption ? { captionDelivered: true } : {}),
            };
          }
          case 'wecom': {
            const assertDelivery = () => {
              assertCurrent();
              assertPersonalWecomTarget(personal.wecom, target);
            };
            if (personal.wecom.getStatus().kind !== 'connected' || personal.wecom.getConfigState().botId?.trim() !== target.scopeId) {
              return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeCom bot is not connected or identity changed.' };
            }
            const ownerId = personal.wecom.getOwnerUserId().trim();
            let lane: string;
            if (target.kind === 'dm') {
              if (!ownerId || target.chatId !== ownerId) {
                return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeCom bot can only DM its configured owner.' };
              }
              lane = ownerId;
            } else {
              lane = encodeWecomGroupLane(target.chatId);
            }
            const sent = await withTempFile(
              params.bytes,
              params.fileName,
              assertDelivery,
              async (tempPath) => {
                const res = await personal.wecom.sendFile(lane, tempPath, params.fileName, {
                  usePendingFrame: false,
                  deliveryCurrent: () => {
                    assertDelivery();
                    return true;
                  },
                });
                if (!res.ok) {
                  assertDelivery();
                  throw new Error(res.reason ?? 'SEND_FAIL');
                }
                return res;
              },
            );
            let captionDelivered: boolean | undefined;
            let warning: string | undefined;
            if (params.caption) {
              try {
                await personal.wecom.sendMarkdownText(lane, params.caption, { assertCurrent: assertDelivery });
                captionDelivered = true;
              } catch {
                captionDelivered = false;
                warning = 'File was delivered, but the follow-up caption failed to send.';
              }
            }
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId ?? 'sent',
              target_id: targetId,
              channel: 'wecom',
              transport: 'personal',
              ...(captionDelivered !== undefined ? { captionDelivered } : {}),
              ...(warning ? { warning } : {}),
            };
          }
          case 'dingtalk': {
            const resolvedLane = personalDingtalkLane(personal.dingtalk, target);
            if (!resolvedLane.ok) return resolvedLane;
            const { lane } = resolvedLane;
            const assertDelivery = () => {
              assertCurrent();
              assertPersonalDingtalkTarget(personal.dingtalk, target);
            };
            const sent = await withTempFile(
              params.bytes,
              params.fileName,
              assertDelivery,
              async (tempPath) => {
                const res = await personal.dingtalk.sendFile(lane, tempPath, params.fileName, {
                  deliveryCurrent: () => {
                    assertDelivery();
                    return true;
                  },
                });
                if (!res.ok) {
                  assertDelivery();
                  throw new Error(res.reason ?? 'SEND_FAIL');
                }
                return res;
              },
            );
            let captionDelivered: boolean | undefined;
            let warning: string | undefined;
            if (params.caption) {
              try {
                await personal.dingtalk.sendMarkdownText(lane, params.caption, { assertCurrent: assertDelivery });
                captionDelivered = true;
              } catch {
                captionDelivered = false;
                warning = 'File was delivered, but the follow-up caption failed to send.';
              }
            }
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId ?? 'sent',
              target_id: targetId,
              channel: 'dingtalk',
              transport: 'personal',
              ...(captionDelivered !== undefined ? { captionDelivered } : {}),
              ...(warning ? { warning } : {}),
            };
          }
          case 'wechat': {
            const assertDelivery = () => {
              assertCurrent();
              if (personal.wechat.getStatus().kind !== 'connected') {
                throw new Error('BOT_NOT_CONNECTED');
              }
            };
            if (personal.wechat.getStatus().kind !== 'connected') {
              return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeChat bot is not connected.' };
            }
            const recentPeer = (await personal.wechat.getMostRecentPeerId())?.trim() || '';
            assertCurrent();
            if (target.kind !== 'dm' || !recentPeer || target.chatId !== recentPeer) {
              return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Personal WeChat bot can only DM the known active peer.' };
            }
            const sent = await withTempFile(
              params.fileStream ?? params.bytes,
              params.fileName,
              assertDelivery,
              async (tempPath) => {
                const currentPeer = (await personal.wechat.getMostRecentPeerId())?.trim() || '';
                assertDelivery();
                if (!currentPeer || currentPeer !== target.chatId) {
                  throw new Error('PERMISSION_DENIED');
                }
                const res = await personal.wechat.sendFile(target.chatId, tempPath, params.fileName, { assertCurrent: assertDelivery });
                if (!res.ok) {
                  if (res.reason === 'DELIVERY_UNKNOWN') {
                    assertCurrent();
                    throw Object.assign(new Error('WeChat delivery could not be confirmed.'), { code: res.reason });
                  }
                  assertDelivery();
                  throw new Error(res.reason ?? 'SEND_FAIL');
                }
                return res;
              },
            );
            let captionDelivered: boolean | undefined;
            let warning: string | undefined;
            if (params.caption) {
              try {
                await personal.wechat.sendText(target.chatId, params.caption, { assertCurrent: assertDelivery });
                captionDelivered = true;
              } catch {
                captionDelivered = false;
                warning = 'File was delivered, but the follow-up caption failed to send.';
              }
            }
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId ?? 'sent',
              target_id: targetId,
              channel: 'wechat',
              transport: 'personal',
              ...(captionDelivered !== undefined ? { captionDelivered } : {}),
              ...(warning ? { warning } : {}),
            };
          }
          case 'slack':
            return { ok: false, errorCode: 'UNSUPPORTED', error: 'Personal Slack transport is not supported; use official Slack.' };
        }
      } catch (error) {
        const failure = error as { status?: number; code?: string | number } | null;
        if (target.channel === 'discord' && (failure?.status === 413 || failure?.code === 40005 || failure?.code === 'FILE_EMPTY_OR_TOO_LARGE')) {
          return { ok: false, errorCode: 'FILE_EMPTY_OR_TOO_LARGE', error: 'Discord rejected the file size for this destination.' };
        }
        const msg = safeErrorMessage(error, `Failed to send ${target.channel} file.`);
        const errorCode = personalSendErrorCode(error);
        return { ok: false, errorCode, error: msg };
      }
    });
  }

  async function editPersonalMessage(
    target: ParsedImTargetId,
    params: { messageId: string; text: string; format?: 'auto' | 'plain' },
    assertCurrent: () => void,
  ): Promise<ImOutboundEditOutcome> {
    const targetId = encodeImTargetId(target);
    try {
      switch (target.channel) {
        case 'telegram': {
          const resolved = resolvePersonalTelegramLane(target, target.threadId, assertCurrent);
          if (!resolved.ok) return resolved;
          const res = await personal.telegram.editOutboundMessage(target.chatId, params.messageId, params.text, {
            assertCurrent: resolved.assertTargetCurrent,
            ...(params.format ? { format: params.format } : {}),
          });
          assertCurrent();
          return {
            ok: true,
            edited: true,
            messageId: params.messageId,
            target_id: targetId,
            channel: 'telegram',
            transport: 'personal',
            renderedMode: res.renderedMode,
          };
        }
        case 'feishu': {
          const resolved = resolvePersonalFeishuLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const verified = await verifyPersonalFeishuMessageInTarget(target, params.messageId, true);
          assertCurrent();
          if (!verified.ok) return verified;
          if (verified.msg.msg_type !== 'interactive') {
            return {
              ok: false,
              errorCode: 'UNSUPPORTED',
              error: 'Feishu only supports editing interactive card messages; use delete_message + send_message for plain text messages.',
            };
          }
          resolved.assertBot();
          await personal.feishu.patchMarkdownCard(params.messageId, params.text);
          assertCurrent();
          return {
            ok: true,
            edited: true,
            messageId: params.messageId,
            target_id: targetId,
            channel: 'feishu',
            transport: 'personal',
            renderedMode: 'card_v2',
          };
        }
        case 'discord': {
          const resolved = resolvePersonalDiscordLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const tools = personal.discord.captureTools(undefined, assertCurrent);
          if (params.text.length > 2000) {
            return { ok: false, errorCode: 'MESSAGE_TOO_LONG', error: 'Discord edits support at most 2,000 characters.' };
          }
          await tools.changeOwnMessage(resolved.laneId, params.messageId, params.text);
          assertCurrent();
          return {
            ok: true,
            edited: true,
            messageId: params.messageId,
            target_id: targetId,
            channel: 'discord',
            transport: 'personal',
            renderedMode: 'markdown',
          };
        }
        default:
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: `Editing messages is not supported on personal ${target.channel}.`,
          };
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const errorCode =
        code === 'MESSAGE_TOO_LONG'
          ? 'MESSAGE_TOO_LONG'
          : error instanceof Error && error.message === 'INVALID_MESSAGE_ID'
            ? 'INVALID_MESSAGE_ID'
            : 'EDIT_FAILED';
      return { ok: false, errorCode, error: safeErrorMessage(error, `Failed to edit ${target.channel} message.`) };
    }
  }

  async function deletePersonalMessage(
    target: ParsedImTargetId,
    params: { messageIds: string[] },
    assertCurrent: () => void,
  ): Promise<ImOutboundDeleteOutcome> {
    const targetId = encodeImTargetId(target);
    try {
      switch (target.channel) {
        case 'telegram': {
          const resolved = resolvePersonalTelegramLane(target, target.threadId, assertCurrent);
          if (!resolved.ok) return resolved;
          const deletedIds: string[] = [];
          const failed: Array<{ messageId: string; code: string; message: string }> = [];
          for (const msgId of params.messageIds) {
            resolved.assertTargetCurrent();
            const nativeId = extractTelegramNativeIdForChat(target.chatId, msgId);
            if (!nativeId) {
              failed.push({
                messageId: msgId,
                code: 'INVALID_MESSAGE_ID',
                message: 'Message id is invalid or belongs to a different Telegram chat.',
              });
              continue;
            }
            const knownOwn = personal.telegram.isKnownOwnMessage(target.chatId, nativeId);
            if (!knownOwn) {
              failed.push({
                messageId: msgId,
                code: 'NOT_OWN_MESSAGE',
                message: 'Can only delete messages sent by this personal Telegram bot.',
              });
              continue;
            }
            try {
              await personal.telegram.deleteOutboundMessage(target.chatId, msgId, resolved.assertTargetCurrent);
              deletedIds.push(msgId);
            } catch (err) {
              failed.push({
                messageId: msgId,
                code: 'DELETE_FAILED',
                message: safeErrorMessage(err, 'Failed to delete Telegram message.'),
              });
            }
          }
          assertCurrent();
          if (deletedIds.length === 0) {
            const first = failed[0];
            return {
              ok: false,
              errorCode: first?.code ?? 'DELETE_FAILED',
              error: first?.message ?? 'Failed to delete Telegram messages.',
            };
          }
          return {
            ok: true,
            deleted: true,
            deletedIds,
            ...(failed.length > 0 ? { failed } : {}),
            target_id: targetId,
            channel: 'telegram',
            transport: 'personal',
          };
        }
        case 'feishu': {
          const resolved = resolvePersonalFeishuLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const deletedIds: string[] = [];
          const failed: Array<{ messageId: string; code: string; message: string }> = [];
          for (const msgId of params.messageIds) {
            assertCurrent();
            resolved.assertBot();
            const verified = await verifyPersonalFeishuMessageInTarget(target, msgId, true);
            assertCurrent();
            resolved.assertBot();
            if (!verified.ok) {
              failed.push({ messageId: msgId, code: verified.errorCode, message: verified.error });
              continue;
            }
            try {
              await personal.feishu.recallMessage(msgId);
              deletedIds.push(msgId);
            } catch (err) {
              failed.push({
                messageId: msgId,
                code: 'DELETE_FAILED',
                message: safeErrorMessage(err, 'Failed to recall Feishu message.'),
              });
            }
          }
          assertCurrent();
          if (deletedIds.length === 0) {
            const first = failed[0];
            return {
              ok: false,
              errorCode: first?.code ?? 'DELETE_FAILED',
              error: first?.message ?? 'Failed to recall Feishu messages.',
            };
          }
          return {
            ok: true,
            deleted: true,
            deletedIds,
            ...(failed.length > 0 ? { failed } : {}),
            target_id: targetId,
            channel: 'feishu',
            transport: 'personal',
          };
        }
        case 'discord': {
          const resolved = resolvePersonalDiscordLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const tools = personal.discord.captureTools(undefined, assertCurrent);
          const deletedIds: string[] = [];
          const failed: Array<{ messageId: string; code: string; message: string }> = [];
          for (const msgId of params.messageIds) {
            assertCurrent();
            try {
              await tools.changeOwnMessage(resolved.laneId, msgId, undefined);
              deletedIds.push(msgId);
            } catch (err) {
              failed.push({
                messageId: msgId,
                code: 'DELETE_FAILED',
                message: safeErrorMessage(err, 'Failed to delete Discord message.'),
              });
            }
          }
          assertCurrent();
          if (deletedIds.length === 0) {
            const first = failed[0];
            return {
              ok: false,
              errorCode: first?.code ?? 'DELETE_FAILED',
              error: first?.message ?? 'Failed to delete Discord messages.',
            };
          }
          return {
            ok: true,
            deleted: true,
            deletedIds,
            ...(failed.length > 0 ? { failed } : {}),
            target_id: targetId,
            channel: 'discord',
            transport: 'personal',
          };
        }
        default:
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: `Deleting/retracting messages is not supported on personal ${target.channel}.`,
          };
      }
    } catch (error) {
      return { ok: false, errorCode: 'DELETE_FAILED', error: safeErrorMessage(error, `Failed to delete ${target.channel} message.`) };
    }
  }

  async function setPersonalReaction(
    target: ParsedImTargetId,
    params: { messageId: string; emoji?: string; remove?: boolean; reactionId?: string },
    assertCurrent: () => void,
  ): Promise<ImOutboundReactionOutcome> {
    const targetId = encodeImTargetId(target);
    const remove = params.remove === true;
    try {
      switch (target.channel) {
        case 'telegram': {
          const resolved = resolvePersonalTelegramLane(target, target.threadId, assertCurrent);
          if (!resolved.ok) return resolved;
          await personal.telegram.setOutboundReaction(target.chatId, params.messageId, remove ? null : (params.emoji ?? null), resolved.assertTargetCurrent);
          assertCurrent();
          return {
            ok: true,
            messageId: params.messageId,
            emoji: remove ? null : (params.emoji ?? null),
            removed: remove,
            target_id: targetId,
            channel: 'telegram',
            transport: 'personal',
          };
        }
        case 'feishu': {
          const resolved = resolvePersonalFeishuLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const verified = await verifyPersonalFeishuMessageInTarget(target, params.messageId, false);
          assertCurrent();
          if (!verified.ok) return verified;
          resolved.assertBot();
          if (remove) {
            const resolvedReactionId =
              params.reactionId ??
              (params.emoji ? lookupFeishuReaction(target.scopeId, params.messageId, params.emoji) : null);
            if (!resolvedReactionId) {
              return {
                ok: false,
                errorCode: 'INVALID_ARGS',
                error: 'Feishu requires reaction_id (or an emoji added in this session) to remove a reaction.',
              };
            }
            await personal.feishu.removeMessageReaction(params.messageId, resolvedReactionId);
            forgetFeishuReaction(target.scopeId, params.messageId, resolvedReactionId);
            assertCurrent();
            return {
              ok: true,
              messageId: params.messageId,
              emoji: params.emoji ?? null,
              removed: true,
              reactionId: resolvedReactionId,
              target_id: targetId,
              channel: 'feishu',
              transport: 'personal',
            };
          }
          const emoji = params.emoji!;
          const reactionId = await personal.feishu.addReactionStrict(params.messageId, emoji);
          rememberFeishuReaction(target.scopeId, params.messageId, emoji, reactionId);
          assertCurrent();
          return {
            ok: true,
            messageId: params.messageId,
            emoji,
            removed: false,
            reactionId,
            target_id: targetId,
            channel: 'feishu',
            transport: 'personal',
          };
        }
        case 'discord': {
          const resolved = resolvePersonalDiscordLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          if (!params.emoji) {
            return { ok: false, errorCode: 'INVALID_ARGS', error: 'Discord requires emoji for both adding and removing reactions.' };
          }
          const tools = personal.discord.captureTools(undefined, assertCurrent);
          await tools.reaction(resolved.laneId, params.messageId, params.emoji, remove);
          assertCurrent();
          return {
            ok: true,
            messageId: params.messageId,
            emoji: params.emoji,
            removed: remove,
            target_id: targetId,
            channel: 'discord',
            transport: 'personal',
          };
        }
        default:
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: `Reactions are not supported on personal ${target.channel}.`,
          };
      }
    } catch (error) {
      return { ok: false, errorCode: 'REACTION_FAILED', error: safeErrorMessage(error, `Failed to update ${target.channel} reaction.`) };
    }
  }

  async function pinPersonalMessage(
    target: ParsedImTargetId,
    params: { messageId: string; unpin?: boolean; silent?: boolean },
    assertCurrent: () => void,
  ): Promise<ImOutboundPinOutcome> {
    const targetId = encodeImTargetId(target);
    const unpin = params.unpin === true;
    try {
      switch (target.channel) {
        case 'telegram': {
          const resolved = resolvePersonalTelegramLane(target, target.threadId, assertCurrent);
          if (!resolved.ok) return resolved;
          await personal.telegram.pinOutboundMessage(target.chatId, params.messageId, unpin, params.silent === true, resolved.assertTargetCurrent);
          assertCurrent();
          return { ok: true, pinned: !unpin, messageId: params.messageId, target_id: targetId, channel: 'telegram', transport: 'personal' };
        }
        case 'feishu': {
          const resolved = resolvePersonalFeishuLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const verified = await verifyPersonalFeishuMessageInTarget(target, params.messageId, false);
          assertCurrent();
          if (!verified.ok) return verified;
          resolved.assertBot();
          if (unpin) await personal.feishu.unpinMessage(params.messageId);
          else await personal.feishu.pinMessage(params.messageId);
          assertCurrent();
          return { ok: true, pinned: !unpin, messageId: params.messageId, target_id: targetId, channel: 'feishu', transport: 'personal' };
        }
        case 'discord': {
          const resolved = resolvePersonalDiscordLane(target, target.threadId);
          if (!resolved.ok) return resolved;
          const tools = personal.discord.captureTools(undefined, assertCurrent);
          await tools.pin(resolved.laneId, params.messageId, unpin);
          assertCurrent();
          return { ok: true, pinned: !unpin, messageId: params.messageId, target_id: targetId, channel: 'discord', transport: 'personal' };
        }
        default:
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: `Pinning messages is not supported on personal ${target.channel}.`,
          };
      }
    } catch (error) {
      return { ok: false, errorCode: 'PIN_FAILED', error: safeErrorMessage(error, `Failed to ${unpin ? 'unpin' : 'pin'} ${target.channel} message.`) };
    }
  }

  async function readPersonalMessages(
    target: ParsedImTargetId,
    params: { threadId: string | null; limit: number; cursor?: string },
    assertCurrent: () => void,
  ): Promise<ImOutboundReadMessagesOutcome> {
    const targetId = encodeImTargetId(target);
    try {
      switch (target.channel) {
        case 'telegram': {
          const resolved = resolvePersonalTelegramLane(target, params.threadId, assertCurrent);
          if (!resolved.ok) return resolved;
          if (target.kind !== 'group') {
            return {
              ok: false,
              errorCode: 'UNSUPPORTED',
              error: 'Telegram Bot API does not expose chat history; local cache reads are available for groups only.',
            };
          }
          const rows = await readTelegramLocalMessages({
            botId: target.scopeId,
            chatId: target.chatId,
            threadId: params.threadId,
            limit: params.limit,
          });
          assertCurrent();
          return {
            ok: true,
            messages: mapLocalGroupMessages(rows),
            source: 'local_cache',
            note: 'Telegram Bot API does not expose chat history; showing messages observed in the local group window.',
            target_id: targetId,
            channel: 'telegram',
            transport: 'personal',
          };
        }
        case 'feishu': {
          const resolved = resolvePersonalFeishuLane(target, params.threadId);
          if (!resolved.ok) return resolved;
          if (target.kind !== 'group') {
            return {
              ok: false,
              errorCode: 'UNSUPPORTED',
              error: 'Personal Feishu read_messages requires a group chat_id (oc_...); DM open_id history is not directly listable.',
            };
          }
          const page = await personal.feishu.fetchChatHistoryPage({
            chatId: target.chatId,
            ...(params.threadId ? { threadId: params.threadId } : {}),
            ...(params.cursor ? { pageToken: params.cursor } : {}),
            pageSize: params.limit,
          });
          assertCurrent();
          return {
            ok: true,
            messages: page.messages.map((m) => ({
              messageId: m.messageId,
              senderId: m.senderOpenId || null,
              senderName: m.senderName || null,
              isBot: m.senderIsBot,
              text: m.text,
              createdAt: m.createTimeMs || null,
              ...(m.threadId ? { threadId: m.threadId } : {}),
              ...(m.attachments.length > 0
                ? {
                    attachments: m.attachments.map((att) => ({
                      name: att.kind === 'file' ? att.fileName : 'image',
                    })),
                  }
                : {}),
            })),
            source: 'live_api',
            ...(page.nextPageToken ? { nextCursor: page.nextPageToken } : {}),
            target_id: targetId,
            channel: 'feishu',
            transport: 'personal',
          };
        }
        case 'discord': {
          const resolved = resolvePersonalDiscordLane(target, params.threadId);
          if (!resolved.ok) return resolved;
          const tools = personal.discord.captureTools(undefined, assertCurrent);
          const page = await tools.history(resolved.laneId, {
            ...(params.cursor ? { before: params.cursor } : {}),
            limit: params.limit,
          });
          assertCurrent();
          return {
            ok: true,
            messages: page.messages.map((m) => ({
              messageId: m.id,
              senderId: m.author.id || null,
              senderName: m.author.name || null,
              isBot: m.author.bot,
              text: m.text,
              createdAt: m.timestamp || null,
              ...(m.attachments.length > 0
                ? {
                    attachments: m.attachments.map((a) => ({
                      name: a.name,
                      ...(a.contentType ? { mimeType: a.contentType } : {}),
                    })),
                  }
                : {}),
            })),
            source: 'live_api',
            ...(page.incomplete && page.messages[0] ? { nextCursor: page.messages[0].id } : {}),
            target_id: targetId,
            channel: 'discord',
            transport: 'personal',
          };
        }
        case 'wecom': {
          if (personal.wecom.getStatus().kind !== 'connected' || personal.wecom.getConfigState().botId?.trim() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal WeCom bot is not connected or identity changed.' };
          }
          if (target.kind !== 'group') {
            return { ok: false, errorCode: 'UNSUPPORTED', error: 'Local message cache reads are available for WeCom groups only.' };
          }
          const rows = await WECOM_PERSONAL_GROUP_WINDOW.readRecentMessages({
            botId: target.scopeId,
            chatId: target.chatId,
            limit: params.limit,
          });
          assertCurrent();
          return {
            ok: true,
            messages: mapLocalGroupMessages(rows),
            source: 'local_cache',
            note: 'Showing messages observed by the personal WeCom bot in the local group window.',
            target_id: targetId,
            channel: 'wecom',
            transport: 'personal',
          };
        }
        case 'dingtalk': {
          if (personal.dingtalk.getStatus().kind !== 'connected' || personal.dingtalk.getPublicState().appKey?.trim() !== target.scopeId) {
            return { ok: false, errorCode: 'BOT_NOT_CONNECTED', error: 'Personal DingTalk bot is not connected or identity changed.' };
          }
          if (target.kind !== 'group') {
            return { ok: false, errorCode: 'UNSUPPORTED', error: 'Local message cache reads are available for DingTalk groups only.' };
          }
          const rows = await DINGTALK_PERSONAL_GROUP_WINDOW.readRecentMessages({
            botId: target.scopeId,
            chatId: target.chatId,
            limit: params.limit,
          });
          assertCurrent();
          return {
            ok: true,
            messages: mapLocalGroupMessages(rows),
            source: 'local_cache',
            note: 'Showing messages observed by the personal DingTalk bot in the local group window.',
            target_id: targetId,
            channel: 'dingtalk',
            transport: 'personal',
          };
        }
        default:
          return {
            ok: false,
            errorCode: 'UNSUPPORTED',
            error: `Reading messages is not supported on personal ${target.channel}.`,
          };
      }
    } catch (error) {
      return { ok: false, errorCode: 'READ_FAILED', error: safeErrorMessage(error, `Failed to read ${target.channel} messages.`) };
    }
  }

  async function sendPersonalPoll(
    target: ParsedImTargetId,
    params: {
      question: string;
      options: string[];
      allowsMultipleAnswers?: boolean;
      isAnonymous?: boolean;
      durationHours?: number;
      replyToMessageId?: string;
      silent?: boolean;
      threadId: string | null;
      idempotencyKey: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundPollOutcome> {
    const targetId = encodeImTargetId(target);
    const cacheKey = `personal:${target.channel}:${target.scopeId}:send_poll:${params.idempotencyKey}`;
    const fingerprint = hashPayload({
      targetId,
      question: params.question,
      options: params.options,
      allowsMultipleAnswers: params.allowsMultipleAnswers ?? false,
      isAnonymous: params.isAnonymous ?? true,
      durationHours: params.durationHours ?? 24,
      replyToMessageId: params.replyToMessageId ?? null,
      silent: params.silent ?? false,
      threadId: params.threadId,
    });
    return idempotency.run(cacheKey, fingerprint, async (): Promise<ImOutboundPollOutcome> => {
      try {
        switch (target.channel) {
          case 'telegram': {
            const resolved = resolvePersonalTelegramLane(target, params.threadId, assertCurrent);
            if (!resolved.ok) return resolved;
            const sent = await personal.telegram.sendOutboundPoll(resolved.lane, {
              assertCurrent: resolved.assertTargetCurrent,
              question: params.question,
              options: params.options,
              ...(params.allowsMultipleAnswers !== undefined ? { allowsMultipleAnswers: params.allowsMultipleAnswers } : {}),
              ...(params.isAnonymous !== undefined ? { isAnonymous: params.isAnonymous } : {}),
              ...(params.silent !== undefined ? { disableNotification: params.silent } : {}),
              ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
            });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              ...(sent.pollId ? { pollId: sent.pollId } : {}),
              target_id: targetId,
              channel: 'telegram',
              transport: 'personal',
            };
          }
          case 'discord': {
            const resolved = resolvePersonalDiscordLane(target, params.threadId);
            if (!resolved.ok) return resolved;
            const tools = personal.discord.captureTools(undefined, assertCurrent);
            const sent = await tools.sendPoll(resolved.laneId, {
              question: params.question,
              options: params.options,
              ...(params.allowsMultipleAnswers !== undefined ? { allowsMultipleAnswers: params.allowsMultipleAnswers } : {}),
              ...(params.durationHours !== undefined ? { durationHours: params.durationHours } : {}),
              ...(params.replyToMessageId ? { replyTo: params.replyToMessageId } : {}),
              ...(params.silent !== undefined ? { silent: params.silent } : {}),
            });
            assertCurrent();
            return {
              ok: true,
              deliveryState: 'sent',
              messageId: sent.messageId,
              target_id: targetId,
              channel: 'discord',
              transport: 'personal',
            };
          }
          default:
            return {
              ok: false,
              errorCode: 'UNSUPPORTED',
              error: `Native polls are not supported on personal ${target.channel}.`,
            };
        }
      } catch (error) {
        return { ok: false, errorCode: personalSendErrorCode(error), error: safeErrorMessage(error, `Failed to send ${target.channel} poll.`) };
      }
    });
  }

  return {
    maxFileBytes(target) {
      const { channel, transport } = target;
      if (transport !== 'official' || (channel !== 'telegram' && channel !== 'feishu' && channel !== 'discord')) return undefined;
      const avail = ports.officialBridge()?.availability()[channel];
      if (!avail?.connected) return undefined;
      return officialAttachmentLimit(channel, !!avail.serverSupportsAttachmentUpload, avail.attachmentMaxBytes);
    },

    async listTargets(filter, assertCurrent): Promise<ImOutboundListResult> {
      const targets: ImOutboundTargetEntry[] = [];
      const channels: ImOutboundChannelStatus[] = [];
      const explicitFilter = Boolean(filter.channel || filter.transport);
      const refresh = filter.refresh === true;

      const jobs: Array<Promise<void>> = [];
      for (const ch of PERSONAL_CHANNELS) {
        if (!shouldInclude(ch, 'personal', filter)) continue;
        switch (ch) {
          case 'telegram':
            jobs.push(listPersonalTelegram(targets, channels, explicitFilter));
            break;
          case 'feishu':
            jobs.push(listPersonalFeishu(targets, channels, refresh, explicitFilter));
            break;
          case 'discord':
            jobs.push(listPersonalDiscord(targets, channels, assertCurrent, explicitFilter));
            break;
          case 'wecom':
            jobs.push(listPersonalWecom(targets, channels, explicitFilter));
            break;
          case 'dingtalk':
            jobs.push(listPersonalDingtalk(targets, channels, explicitFilter));
            break;
          case 'wechat':
            jobs.push(listPersonalWechat(targets, channels, explicitFilter));
            break;
        }
      }
      for (const provider of OFFICIAL_PROVIDERS) {
        if (!shouldInclude(provider, 'official', filter)) continue;
        jobs.push(listOfficialProvider(provider, targets, channels, filter, explicitFilter));
      }
      if (shouldInclude('wecom', 'official', filter)) listOfficialWecom(channels, explicitFilter);
      if (shouldInclude('dingtalk', 'official', filter)) listOfficialDingtalk(channels, explicitFilter);
      const slackTargets: ImOutboundTargetEntry[] = [];
      if (shouldInclude('slack', 'official', filter)) {
        jobs.push(slackHelper.listTargets(slackTargets, channels, filter, explicitFilter, assertCurrent));
      }

      await Promise.all(jobs);
      assertCurrent();

      const filtered = [
        ...targets.filter((entry) => matchesQuery(entry, filter.query)),
        ...slackTargets,
      ];
      return { targets: filtered, channels };
    },

    async sendMessage(target, params, assertCurrent): Promise<ImOutboundSendOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          const targetId = encodeImTargetId(target);
          const cacheKey = `official:slack:${target.scopeId}:send_message:${params.idempotencyKey}`;
          const fingerprint = hashPayload({
            targetId,
            text: params.text,
            threadId: params.threadId,
            replyToMessageId: params.replyToMessageId ?? null,
          });
          return idempotency.run(cacheKey, fingerprint, () =>
            slackHelper.sendMessage(target, params, assertCurrent),
          );
        }
        const usesV2 = Boolean(params.replyToMessageId || params.silent || params.format === 'plain');
        return sendOfficial(
          target,
          IM_OUTBOUND_TOOL_SEND_MESSAGE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...feishuPlacementArgs(ports.officialBridge(), target, params),
            ...(params.threadId ? { threadId: params.threadId } : {}),
            ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
            ...(params.silent !== undefined ? { silent: params.silent } : {}),
            ...(params.format ? { format: params.format } : {}),
            text: params.text,
            idempotencyKey: params.idempotencyKey,
          },
          assertCurrent,
          usesV2,
        );
      }
      return sendPersonalMessage(target, params, assertCurrent);
    },

    async sendFile(target, params, assertCurrent): Promise<ImOutboundSendOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          const targetId = encodeImTargetId(target);
          const cacheKey = `official:slack:${target.scopeId}:send_file:${params.idempotencyKey}`;
          const bytesHash = params.fileStream?.digest ?? createHash('sha256').update(params.bytes).digest('hex');
          const fingerprint = hashPayload({
            targetId,
            fileName: params.fileName,
            mimeType: params.mimeType,
            caption: params.caption ?? null,
            threadId: params.threadId,
            replyToMessageId: params.replyToMessageId ?? null,
            bytesHash,
          });
          return idempotency.run(cacheKey, fingerprint, () =>
            slackHelper.sendFile(target, params, assertCurrent),
          );
        }
        const usesV2 = Boolean(params.replyToMessageId || params.asDocument || params.silent);
        return sendOfficial(
          target,
          IM_OUTBOUND_TOOL_SEND_FILE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...feishuPlacementArgs(ports.officialBridge(), target, params),
            ...(params.threadId ? { threadId: params.threadId } : {}),
            ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
            ...(params.asDocument !== undefined ? { asDocument: params.asDocument } : {}),
            ...(params.silent !== undefined ? { silent: params.silent } : {}),
            fileName: params.fileName,
            mimeType: params.mimeType,
            ...(target.channel === 'telegram' || target.channel === 'feishu' || target.channel === 'discord'
              ? { attachmentBytes: params.fileStream ?? params.bytes, checkUpload: assertCurrent }
              : { dataBase64: params.bytes.toString('base64') }),
            ...(params.caption ? { caption: params.caption } : {}),
            idempotencyKey: params.idempotencyKey,
          },
          assertCurrent,
          usesV2,
        );
      }
      return sendPersonalFile(target, params, assertCurrent);
    },

    async editMessage(target, params, assertCurrent): Promise<ImOutboundEditOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return slackHelper.editMessage(target, params, assertCurrent);
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_EDIT_MESSAGE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            messageId: params.messageId,
            text: params.text,
            ...(params.format ? { format: params.format } : {}),
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const edited = res.result as ImOutboundEditResult;
        return {
          ok: true,
          edited: true,
          messageId: edited.messageId,
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
          ...(edited.renderedMode ? { renderedMode: edited.renderedMode } : {}),
        };
      }
      return editPersonalMessage(target, params, assertCurrent);
    },

    async deleteMessage(target, params, assertCurrent): Promise<ImOutboundDeleteOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return slackHelper.deleteMessage(target, params, assertCurrent);
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_DELETE_MESSAGE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            messageIds: params.messageIds,
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const deleted = res.result as ImOutboundDeleteResult;
        return {
          ok: true,
          deleted: true,
          deletedIds: deleted.deletedIds,
          ...(deleted.failed && deleted.failed.length > 0 ? { failed: deleted.failed } : {}),
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
        };
      }
      return deletePersonalMessage(target, params, assertCurrent);
    },

    async setReaction(target, params, assertCurrent): Promise<ImOutboundReactionOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return slackHelper.setReaction(target, params, assertCurrent);
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_SET_REACTION,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            messageId: params.messageId,
            ...(params.emoji ? { emoji: params.emoji } : {}),
            ...(params.remove !== undefined ? { remove: params.remove } : {}),
            ...(params.reactionId ? { reactionId: params.reactionId } : {}),
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const reacted = res.result as ImOutboundReactionResult;
        return {
          ok: true,
          messageId: reacted.messageId,
          emoji: reacted.emoji,
          removed: reacted.removed,
          ...(reacted.reactionId ? { reactionId: reacted.reactionId } : {}),
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
        };
      }
      return setPersonalReaction(target, params, assertCurrent);
    },

    async pinMessage(target, params, assertCurrent): Promise<ImOutboundPinOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return slackHelper.pinMessage(target, params, assertCurrent);
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_PIN_MESSAGE,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            messageId: params.messageId,
            ...(params.unpin !== undefined ? { unpin: params.unpin } : {}),
            ...(params.silent !== undefined ? { silent: params.silent } : {}),
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const pinned = res.result as ImOutboundPinResult;
        return {
          ok: true,
          pinned: pinned.pinned,
          messageId: pinned.messageId,
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
        };
      }
      return pinPersonalMessage(target, params, assertCurrent);
    },

    async readMessages(target, params, assertCurrent): Promise<ImOutboundReadMessagesOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return slackHelper.readMessages(target, params, assertCurrent);
        }
        if (target.channel === 'telegram') {
          const targetId = encodeImTargetId(target);
          if (target.kind !== 'group') {
            return {
              ok: false,
              errorCode: 'UNSUPPORTED',
              error: 'Telegram Bot API does not expose DM chat history; local cache reads are available for groups only.',
            };
          }
          const bridge = ports.officialBridge();
          if (!bridge) {
            return { ok: false, errorCode: 'HOOK_NOT_CONNECTED', error: 'Official IM bridge is not initialized.' };
          }
          const binding = bridge
            .availability()
            .telegram.bindings.find((b) => b.bindingId === target.scopeId);
          if (!binding) {
            return { ok: false, errorCode: 'NOT_BOUND', error: 'Official Telegram binding is no longer active.' };
          }
          const rows = await bridge.readOfficialTelegramLocalMessages({
            principalId: binding.principalId,
            chatId: target.chatId,
            threadId: params.threadId,
            limit: params.limit,
          });
          assertCurrent();
          const stillBound = bridge
            .availability()
            .telegram.bindings.some(
              (b) => b.bindingId === binding.bindingId && b.principalId === binding.principalId,
            );
          if (!stillBound) {
            return { ok: false, errorCode: 'NOT_BOUND', error: 'Official Telegram binding changed while reading local history.' };
          }
          return {
            ok: true,
            messages: mapLocalGroupMessages(rows),
            source: 'local_cache',
            note: 'Telegram Bot API does not expose chat history; showing messages observed in the local group window.',
            target_id: targetId,
            channel: 'telegram',
            transport: 'official',
          };
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_READ_MESSAGES,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...(params.threadId ? { threadId: params.threadId } : {}),
            limit: params.limit,
            ...(params.cursor ? { cursor: params.cursor } : {}),
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const read = res.result as ImOutboundReadMessagesResult;
        return {
          ok: true,
          messages: read.messages,
          source: read.source,
          ...(read.nextCursor !== undefined ? { nextCursor: read.nextCursor } : {}),
          ...(read.note ? { note: read.note } : {}),
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
        };
      }
      return readPersonalMessages(target, params, assertCurrent);
    },

    async sendPoll(target, params, assertCurrent): Promise<ImOutboundPollOutcome> {
      if (target.transport === 'official') {
        if (target.channel === 'slack') {
          return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack does not have a native Bot poll API.' };
        }
        const res = await callOfficialToolRaw(
          target,
          IM_OUTBOUND_TOOL_SEND_POLL,
          {
            bindingId: target.scopeId,
            chatId: target.chatId,
            kind: target.kind,
            ...(params.threadId ? { threadId: params.threadId } : {}),
            question: params.question,
            options: params.options,
            ...(params.allowsMultipleAnswers !== undefined ? { allowsMultipleAnswers: params.allowsMultipleAnswers } : {}),
            ...(params.isAnonymous !== undefined ? { isAnonymous: params.isAnonymous } : {}),
            ...(params.durationHours !== undefined ? { durationHours: params.durationHours } : {}),
            ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
            ...(params.silent !== undefined ? { silent: params.silent } : {}),
            idempotencyKey: params.idempotencyKey,
          },
          assertCurrent,
        );
        if (!res.ok) return res;
        const poll = res.result as ImOutboundPollResult;
        return {
          ok: true,
          deliveryState: 'sent',
          messageId: poll.messageId,
          ...(poll.pollId ? { pollId: poll.pollId } : {}),
          target_id: encodeImTargetId(target),
          channel: target.channel,
          transport: 'official',
        };
      }
      return sendPersonalPoll(target, params, assertCurrent);
    },
  };
}
