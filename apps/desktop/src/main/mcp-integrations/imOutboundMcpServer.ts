import { MEDIA_MIME, mediaDisplayName } from '@cindy/im/media';
import { DISCORD_CREATE_MESSAGE_MAX_BYTES, MAX_DINGTALK_FILE_BYTES, WECOM_MAX_MEDIA_BYTES } from '@cindy/im/outboundLimits';
import { TELEGRAM_LOCAL_LIMIT, ATTACHMENT_LIMITS, DISCORD_STANDARD_UPLOAD_LIMIT } from '@cindy/slack-hook-protocol';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LiziMcpSessionContext } from '@cindy/mcps';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';

import { isPeerTargetId, PEER_OUTBOUND_CHANNEL, type PeerOutboundPort } from '../peer-inbox/peerInboxOutboundCore.js';

export const IM_OUTBOUND_CAPABILITY = {
  title: 'IM Messaging',
  description: 'Unified cross-platform IM tool across connected personal and official bots (Telegram, Feishu/Lark, Discord, Slack, WeCom, DingTalk, WeChat) and Cindy messages to other people\'s Cindy: list targets with capabilities and formatting guides, send/edit/delete messages, send files, react, pin, read history, and send polls.',
  source: 'builtin',
} as const;

export const IM_OUTBOUND_CHANNELS = [
  'telegram',
  'feishu',
  'discord',
  'slack',
  'wecom',
  'dingtalk',
  'wechat',
] as const;
export type ImOutboundChannel = (typeof IM_OUTBOUND_CHANNELS)[number];

export const IM_OUTBOUND_TRANSPORTS = ['personal', 'official'] as const;
export type ImOutboundTransport = (typeof IM_OUTBOUND_TRANSPORTS)[number];

export const IM_OUTBOUND_TARGET_KINDS = ['dm', 'group', 'channel'] as const;
export type ImOutboundTargetKind = (typeof IM_OUTBOUND_TARGET_KINDS)[number];

export type ImOutboundRenderedMode =
  | 'rich_markdown'
  | 'html_fallback'
  | 'card_v2'
  | 'markdown'
  | 'plain_text';

export interface ImOutboundTargetCapabilities {
  sendText: boolean;
  sendFile: boolean;
  editMessage: boolean;
  deleteMessage: boolean;
  replyMessage: boolean;
  reactions: boolean;
  pinMessage: boolean;
  readMessages: boolean;
  sendPoll: boolean;
}

export interface ImOutboundChannelFormatting {
  format:
    | 'gfm_markdown'
    | 'feishu_card_markdown'
    | 'discord_markdown'
    | 'slack_mrkdwn'
    | 'wecom_markdown'
    | 'dingtalk_markdown'
    | 'plain_text';
  supports_tables: boolean;
  max_chars_per_message: number;
  max_file_mb: number | null;
  guidance: string;
}

export const IM_CHANNEL_FORMATTING: Record<ImOutboundChannel, ImOutboundChannelFormatting> = {
  telegram: {
    format: 'gfm_markdown',
    supports_tables: true,
    max_chars_per_message: 4096,
    max_file_mb: ATTACHMENT_LIMITS.telegram / (1024 * 1024),
    guidance:
      'Use standard GFM Markdown directly, including native Markdown tables (| Col | ... |), headings, bold/italic, links, and fenced code blocks. Both personal and official Telegram bots render native tables via sendRichMessage (with aligned monospace fallback). Do NOT rewrite tables into bullet lists.',
  },
  feishu: {
    format: 'feishu_card_markdown',
    supports_tables: true,
    max_chars_per_message: 10000,
    max_file_mb: ATTACHMENT_LIMITS.feishu / (1024 * 1024),
    guidance:
      'Use standard GFM Markdown including tables, headings, lists, links, and fenced code blocks (rendered via Feishu Markdown Card v2). Prefer concise tables (< 6 columns).',
  },
  discord: {
    format: 'discord_markdown',
    supports_tables: false,
    max_chars_per_message: 2000,
    max_file_mb: DISCORD_CREATE_MESSAGE_MAX_BYTES / (1024 * 1024),
    guidance:
      'The file must fit the destination upload allowance and the total message request size, including multipart overhead. Discord supports Markdown (bold, italic, links, headings, fenced code blocks) but does NOT render Markdown tables. Wrap tabular data in a ```text code block or use concise bullet lists. Long messages are chunked around 2000 chars.',
  },
  slack: {
    format: 'slack_mrkdwn',
    supports_tables: false,
    max_chars_per_message: 4000,
    max_file_mb: ATTACHMENT_LIMITS.slack / (1024 * 1024),
    guidance:
      'Use Slack mrkdwn: *bold*, _italic_, ~strike~, <url|label>, `code`, ```code block```. Slack does NOT render Markdown tables; format tabular data inside a ``` code block or concise bullet points.',
  },
  wecom: {
    format: 'wecom_markdown',
    supports_tables: false,
    max_chars_per_message: 4096,
    max_file_mb: WECOM_MAX_MEDIA_BYTES / (1024 * 1024),
    guidance:
      'WeCom supports basic Markdown (bold, links, quotes, inline code, headings) but does not reliably render GFM tables. Use bullet lists or aligned code blocks for tabular data.',
  },
  dingtalk: {
    format: 'dingtalk_markdown',
    supports_tables: false,
    max_chars_per_message: 3500,
    max_file_mb: MAX_DINGTALK_FILE_BYTES / (1024 * 1024),
    guidance:
      'Personal DingTalk renders basic Markdown (headings, bold, links, lists, quotes, fenced code blocks); put a blank line between paragraphs. Tables are not reliably rendered; use bullet lists instead. Use format "plain" for literal text. Files up to 20 MB are sent as attachments (images inline).',
  },
  wechat: {
    format: 'plain_text',
    supports_tables: false,
    max_chars_per_message: 4000,
    max_file_mb: null,
    guidance:
      'WeChat determines the file size limit at upload time. WeChat sends plain text (raw Markdown symbols render literally). Avoid Markdown syntax and use clean line breaks and indentation.',
  },
};

export const DINGTALK_OFFICIAL_FORMATTING: ImOutboundChannelFormatting = {
  format: 'dingtalk_markdown',
  supports_tables: false,
  max_chars_per_message: 5000,
  max_file_mb: 20,
  guidance:
    'The official DingTalk organization bot replies with a streaming AI card that renders basic Markdown (headings, bold, links, lists, quotes, fenced code blocks). Tables are not reliably rendered; use bullet lists instead. Sent messages cannot be edited, and in group chats the bot only receives messages that @-mention it.',
};

export function officialAttachmentLimit(
  channel: 'telegram' | 'feishu' | 'discord', supportsUpload: boolean, attachmentMaxBytes?: number,
): number {
  if (!supportsUpload) return (channel === 'discord' ? 8 : 20) * 1024 * 1024;
  return attachmentMaxBytes ?? (channel === 'discord' ? DISCORD_STANDARD_UPLOAD_LIMIT : ATTACHMENT_LIMITS[channel]);
}

export function officialChannelFormatting(channel: ImOutboundChannel, supportsUpload = false, attachmentMaxBytes?: number): ImOutboundChannelFormatting {
  const formatting = IM_CHANNEL_FORMATTING[channel];
  if (channel === 'telegram' || channel === 'feishu' || channel === 'discord') {
    const limit = officialAttachmentLimit(channel, supportsUpload, attachmentMaxBytes);
    return { ...formatting, max_file_mb: limit === TELEGRAM_LOCAL_LIMIT ? limit / 1_000_000 : Math.ceil(limit / 1024 ** 2) };
  }
  if (channel === 'wechat' || (!supportsUpload && channel === 'wecom')) {
    return { ...formatting, max_file_mb: 20 };
  }
  return formatting;
}

const CHANNEL_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_CHANNELS);
const TRANSPORT_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_TRANSPORTS);
const KIND_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_TARGET_KINDS);

const MAX_TEXT_CHARS = 32_000;
const MAX_CAPTION_CHARS = 1_024;
const MAX_DELETE_BATCH = 20;
const INLINE_FILE_BYTES = 20 * 1024 * 1024;

export interface ParsedImTargetId {
  transport: ImOutboundTransport;
  channel: ImOutboundChannel;
  scopeId: string;
  kind: ImOutboundTargetKind;
  chatId: string;
  threadId: string | null;
}

export function encodeImTargetId(target: ParsedImTargetId): string {
  const parts = [
    target.transport,
    target.channel,
    encodeURIComponent(target.scopeId),
    target.kind,
    encodeURIComponent(target.chatId),
  ];
  if (target.threadId !== null && target.threadId.length > 0) {
    parts.push(encodeURIComponent(target.threadId));
  }
  return parts.join(':');
}

export function parseImTargetId(raw: string): ParsedImTargetId | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 5 && parts.length !== 6) return null;
  const [transport, channel, encScope, kind, encChat, encThread] = parts;
  if (!transport || !TRANSPORT_SET.has(transport)) return null;
  if (!channel || !CHANNEL_SET.has(channel)) return null;
  if (!kind || !KIND_SET.has(kind)) return null;
  let scopeId: string;
  let chatId: string;
  let threadId: string | null = null;
  try {
    scopeId = decodeURIComponent(encScope ?? '');
    chatId = decodeURIComponent(encChat ?? '');
    if (encThread !== undefined) {
      threadId = decodeURIComponent(encThread);
      if (!threadId) return null;
    }
  } catch {
    return null;
  }
  if (!scopeId || !chatId) return null;
  return {
    transport: transport as ImOutboundTransport,
    channel: channel as ImOutboundChannel,
    scopeId,
    kind: kind as ImOutboundTargetKind,
    chatId,
    threadId,
  };
}

export interface ImOutboundTargetEntry {
  target_id: string;
  channel: ImOutboundChannel;
  transport: ImOutboundTransport;
  kind: ImOutboundTargetKind;
  name: string | null;
  chat_id: string;
  thread_id: string | null;
  scope_id: string;
  scope_name: string | null;
  can_send_text: boolean;
  can_send_file: boolean;
  capabilities?: ImOutboundTargetCapabilities;
}

export interface ImOutboundChannelStatus {
  channel: ImOutboundChannel;
  transport: ImOutboundTransport;
  available: boolean;
  reason?: string;
  incomplete?: boolean;
  note?: string;
  formatting?: ImOutboundChannelFormatting;
}

export interface ImOutboundListResult {
  targets: ImOutboundTargetEntry[];
  channels: ImOutboundChannelStatus[];
  note?: string;
}

export interface ImOutboundFailureOutcome {
  ok: false;
  errorCode: string;
  error: string;
  retryable?: boolean;
}

export type ImOutboundSendOutcome =
  | {
      ok: true;
      deliveryState: 'sent';
      messageId: string;
      messageIds?: string[];
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
      attributed?: boolean;
      renderedMode?: ImOutboundRenderedMode;
      captionDelivered?: boolean;
      warning?: string;
    }
  | ImOutboundFailureOutcome;

export type ImOutboundEditOutcome =
  | {
      ok: true;
      edited: true;
      messageId: string;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
      renderedMode?: ImOutboundRenderedMode;
    }
  | ImOutboundFailureOutcome;

export type ImOutboundDeleteOutcome =
  | {
      ok: true;
      deleted: true;
      deletedIds: string[];
      failed?: Array<{ messageId: string; code: string; message: string }>;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
    }
  | ImOutboundFailureOutcome;

export type ImOutboundReactionOutcome =
  | {
      ok: true;
      messageId: string;
      emoji: string | null;
      removed: boolean;
      reactionId?: string;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
    }
  | ImOutboundFailureOutcome;

export type ImOutboundPinOutcome =
  | {
      ok: true;
      pinned: boolean;
      messageId: string;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
    }
  | ImOutboundFailureOutcome;

export interface ImOutboundReadMessageItem {
  messageId: string;
  senderId: string | null;
  senderName: string | null;
  isBot: boolean;
  text: string;
  createdAt: number | null;
  replyToMessageId?: string | null;
  threadId?: string | null;
  attachments?: Array<{ name: string; mimeType?: string | null }>;
}

export type ImOutboundReadMessagesOutcome =
  | {
      ok: true;
      messages: ImOutboundReadMessageItem[];
      source: 'live_api' | 'local_cache';
      nextCursor?: string | null;
      note?: string;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
    }
  | ImOutboundFailureOutcome;

export type ImOutboundPollOutcome =
  | {
      ok: true;
      deliveryState: 'sent';
      messageId: string;
      pollId?: string;
      target_id: string;
      channel: ImOutboundChannel;
      transport: ImOutboundTransport;
    }
  | ImOutboundFailureOutcome;

export class ImOutboundError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ImOutboundError';
    this.code = code;
  }
}

export interface ImOutboundCallerFacts {
  sessionRow: {
    source: string;
    status: string;
    botId: string | null;
    botRole?: string | null;
    botRouteKey?: string | null;
    botArchivedAt?: number | null;
    botStatus?: string | null;
  } | null;
  channelScope: {
    companion: boolean;
    chatKind: 'direct' | 'group';
    requesterIsOwner: boolean;
  } | null;
  sharedGuestTurnActive?: boolean;
  accountScopedInput?: boolean;
  groupInput?: boolean;
}

const SELF_ZONE_IM_OUTBOUND_SOURCES = new Set([
  'desktop',
  'bot',
  'scheduler',
  'plugin',
  'plugin-page',
  'side-chat',
  'cindy-make',
  'learn',
  'telegram',
  'feishu',
  'discord',
  'discord-hook',
  'slack',
  'wecom',
  'wecom-hook',
  'dingtalk',
  'dingtalk-hook',
  'taptap-hook',
  'wechat',
  'imessage',
]);

export type ImOutboundCallerScope = 'full' | 'peer_only';

export function evaluateImOutboundCallerPolicy(
  facts: ImOutboundCallerFacts,
): { allowed: true; scope: ImOutboundCallerScope } | { allowed: false; code: string; message: string } {
  const { sessionRow, channelScope, sharedGuestTurnActive = false, accountScopedInput } = facts;
  if (!sessionRow) {
    return { allowed: false, code: 'CALLER_UNAVAILABLE', message: 'Active task session could not be verified.' };
  }
  const allowedSource = SELF_ZONE_IM_OUTBOUND_SOURCES.has(sessionRow.source);
  const inactiveBotLink =
    sessionRow.botId !== null
    && (sessionRow.botArchivedAt != null || (sessionRow.botStatus != null && sessionRow.botStatus !== 'active'));
  const subject = resolveHostExecutionSubject({
    accountScopeActive:
      allowedSource
      && !inactiveBotLink
      && (channelScope !== null ? channelScope.requesterIsOwner : accountScopedInput === true),
    outlet:
      sessionRow.botId !== null || channelScope?.companion === true
        ? 'companion'
        : channelScope !== null
          ? 'im-owner'
          : sessionRow.source === 'scheduler'
            ? 'scheduler'
            : 'desktop',
    botId: sessionRow.botId,
    botLinkRole: sessionRow.botRole ?? null,
    botRouteKey: sessionRow.botRouteKey ?? null,
    sharedTaskGuest: sharedGuestTurnActive || sessionRow.source === 'shared',
    channelNonOwner: channelScope !== null && !channelScope.requesterIsOwner,
    channelGuest: sessionRow.source === 'x',
    fallbackExternalSurface: facts.groupInput ? 'cloud-group' : undefined,
  });
  const decision = evaluateCapabilityPolicy(subject, 'outboundIm', {
    sessionStatus: sessionRow.status,
  });
  if (!decision.allowed) {
    return {
      allowed: false,
      code: 'PERMISSION_DENIED',
      message: decision.reason ?? 'Current turn is not authorized for user IM outbound messaging.',
    };
  }
  return { allowed: true, scope: 'full' };
}

export interface ImOutboundCallerAuthorizerDeps<TDb = unknown> {
  getDb(): TDb | null;
  getActiveAccountScopeKey(): string;
  isAppSessionBoundaryPending(): boolean;
  getSessionInstanceId(sessionId: string): string | undefined;
  getInputState(sessionId: string): { boundary: string; key: string; groupInput: boolean };
  readChannelScope(context: LiziMcpSessionContext): {
    companion: boolean;
    chatKind: 'direct' | 'group';
    requesterIsOwner: boolean;
    assertCurrent?: () => void;
  } | null;
  resolveFeishuPlacement?(context: LiziMcpSessionContext): FeishuOutboundPlacement | undefined;
  isSharedGuestTurnActive(sessionId: string): boolean;
  isActiveInputAccountScoped(sessionId: string): boolean;
  loadSessionRow(
    db: TDb,
    sessionId: string,
  ): Promise<{
    source: string;
    status: string;
    botId: string | null;
    botRole?: string | null;
    botRouteKey?: string | null;
    botArchivedAt?: number | null;
    botStatus?: string | null;
  } | null>;
}

export function createImOutboundCallerAuthorizer<TDb>(
  deps: ImOutboundCallerAuthorizerDeps<TDb>,
): ImOutboundMcpDeps['authorizeCaller'] {
  return async (context) => {
    const db = deps.getDb();
    const accountScope = deps.getActiveAccountScopeKey();
    const sessionId = context.sessionId;
    if (!db || !sessionId || !context.sessionInstanceId) {
      throw new ImOutboundError('CALLER_UNAVAILABLE', 'Active task session is unavailable.');
    }
    const initialInput = deps.getInputState(sessionId);
    const initialScope = deps.readChannelScope(context);
    const assertBoundary = () => {
      const input = deps.getInputState(sessionId);
      if (
        deps.isAppSessionBoundaryPending() ||
        deps.getActiveAccountScopeKey() !== accountScope ||
        deps.getDb() !== db ||
        deps.getSessionInstanceId(sessionId) !== context.sessionInstanceId ||
        input.boundary !== initialInput.boundary ||
        deps.readChannelScope(context) !== initialScope ||
        input.key !== initialInput.key
      ) {
        throw new ImOutboundError('CALLER_CHANGED', 'Session or account boundary changed.');
      }
    };
    const assertCurrent = () => {
      assertBoundary();
      if (deps.isSharedGuestTurnActive(sessionId)) {
        throw new ImOutboundError('CALLER_CHANGED', 'Session or account boundary changed.');
      }
      if (initialScope) {
        if (!initialScope.requesterIsOwner) {
          throw new ImOutboundError('CALLER_CHANGED', 'Session or account boundary changed.');
        }
        if (initialScope.assertCurrent) {
          try {
            initialScope.assertCurrent();
          } catch {
            throw new ImOutboundError('CALLER_CHANGED', 'Session or account boundary changed.');
          }
        }
      } else if (!deps.isActiveInputAccountScoped(sessionId)) {
        throw new ImOutboundError('CALLER_CHANGED', 'Session or account boundary changed.');
      }
    };
    assertBoundary();
    const row = await deps.loadSessionRow(db, sessionId);
    assertBoundary();
    const decision = evaluateImOutboundCallerPolicy({
      sessionRow: row,
      channelScope: initialScope
        ? {
            companion: initialScope.companion,
            chatKind: initialScope.chatKind,
            requesterIsOwner: initialScope.requesterIsOwner,
          }
        : null,
      sharedGuestTurnActive: deps.isSharedGuestTurnActive(sessionId),
      accountScopedInput: deps.isActiveInputAccountScoped(sessionId),
      groupInput: initialInput.groupInput,
    });
    if (!decision.allowed) {
      throw new ImOutboundError(decision.code, decision.message);
    }
    assertCurrent();
    const feishuPlacement = decision.scope === 'full' ? deps.resolveFeishuPlacement?.(context) : undefined;
    return { assertCurrent, scope: decision.scope, ...(feishuPlacement ? { feishuPlacement } : {}) };
  };
}

export interface FeishuOutboundPlacement {
  requestId: string;
  appId: string;
  openId: string;
  chatId: string;
}

export interface ImOutboundAdapter {
  maxFileBytes?(target: ParsedImTargetId): number | undefined;
  listTargets(
    filter: {
      channel?: ImOutboundChannel;
      transport?: ImOutboundTransport;
      query?: string;
      refresh?: boolean;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundListResult>;
  sendMessage(
    target: ParsedImTargetId,
    params: {
      text: string;
      threadId: string | null;
      replyToMessageId?: string;
      silent?: boolean;
      format?: 'auto' | 'plain';
      idempotencyKey: string;
      feishuPlacement?: FeishuOutboundPlacement;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
  sendFile(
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
      feishuPlacement?: FeishuOutboundPlacement;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
  editMessage(
    target: ParsedImTargetId,
    params: {
      messageId: string;
      text: string;
      format?: 'auto' | 'plain';
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundEditOutcome>;
  deleteMessage(
    target: ParsedImTargetId,
    params: {
      messageIds: string[];
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundDeleteOutcome>;
  setReaction(
    target: ParsedImTargetId,
    params: {
      messageId: string;
      emoji?: string;
      remove?: boolean;
      reactionId?: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundReactionOutcome>;
  pinMessage(
    target: ParsedImTargetId,
    params: {
      messageId: string;
      unpin?: boolean;
      silent?: boolean;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundPinOutcome>;
  readMessages(
    target: ParsedImTargetId,
    params: {
      threadId: string | null;
      limit: number;
      cursor?: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundReadMessagesOutcome>;
  sendPoll(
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
  ): Promise<ImOutboundPollOutcome>;
}

export interface ImOutboundMcpDeps {
  getSessionContext(): LiziMcpSessionContext;
  authorizeCaller(context: LiziMcpSessionContext): Promise<{
    assertCurrent(): void;
    scope?: ImOutboundCallerScope;
    feishuPlacement?: FeishuOutboundPlacement;
  }>;
  authorizeFile(context: LiziMcpSessionContext, realFilePath: string): Promise<boolean>;
  adapter: ImOutboundAdapter;
  peer?: PeerOutboundPort;
}

const EXT_TO_MIME: Record<string, string> = {
  ...MEDIA_MIME,
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function inferMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

function sanitizeDisplayName(raw: string): string {
  const base = path.posix.basename(raw.replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').trim();
  return base || 'attachment';
}

function jsonResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    ...(isError ? { isError: true } : {}),
  };
}

export interface OutboundFileStream {
  length: number;
  digest: string;
  open(): ReadableStream<Uint8Array>;
  verify(): void;
}

async function outboundFileStream(handle: fs.FileHandle, length: number, check: () => void): Promise<OutboundFileStream> {
  const read = async (offset: number) => {
    check();
    const chunk = Buffer.alloc(Math.min(length - offset, 1024 * 1024));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new ImOutboundError('FILE_READ_FAILED', 'Unexpected end of file.');
    return chunk.subarray(0, bytesRead);
  };
  const expected = createHash('sha256');
  for (let offset = 0; offset < length;) {
    const bytes = await read(offset);
    expected.update(bytes);
    offset += bytes.length;
  }
  const digest = expected.digest('hex');
  let actual: string | undefined;
  return {
    length, digest,
    open() {
      let offset = 0;
      const hash = createHash('sha256');
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await read(offset);
          offset += chunk.length;
          hash.update(chunk);
          controller.enqueue(chunk);
          if (offset === length) {
            actual = hash.digest('hex');
            controller.close();
          }
        },
      });
    },
    verify() {
      if (actual !== digest) throw new ImOutboundError('FILE_READ_FAILED', 'File changed while uploading. Please retry.');
    },
  };
}

function maxFileBytesFor({ channel, transport }: ParsedImTargetId): number | null {
  if (channel === 'slack' && transport === 'personal') return INLINE_FILE_BYTES;
  if (channel === 'wechat') return transport === 'personal' ? null : INLINE_FILE_BYTES;
  if (channel === 'discord' && transport === 'personal') return DISCORD_CREATE_MESSAGE_MAX_BYTES - 1;
  return ATTACHMENT_LIMITS[channel];
}

function requireTarget(targetId: string): ParsedImTargetId {
  if (isPeerTargetId(targetId)) {
    throw new ImOutboundError('UNSUPPORTED_ON_CHANNEL', 'Cindy message targets only support send_message with text.');
  }
  const target = parseImTargetId(targetId);
  if (!target) {
    throw new ImOutboundError('INVALID_TARGET_ID', 'target_id is invalid; call list_targets first.');
  }
  return target;
}

const IM_LIST_TARGETS_SCHEMA = z.object({
  channel: z.enum([...IM_OUTBOUND_CHANNELS, PEER_OUTBOUND_CHANNEL]).optional().describe('Filter by IM platform, or "cindy" for Cindy messages.'),
  transport: z.enum(IM_OUTBOUND_TRANSPORTS).optional().describe('Filter by personal or official bot.'),
  query: z.string().min(1).max(128).optional().describe('Case-insensitive substring match on chat name or id. For Cindy messages it searches colleagues by name or department.'),
  refresh: z.boolean().optional().describe('Bypass short-lived target/membership caches.'),
});
const IM_SEND_MESSAGE_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  text: z.string().min(1).max(MAX_TEXT_CHARS).describe('Message body formatted according to channels[].formatting from list_targets.'),
  thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override when sending into a thread.'),
  reply_to_message_id: z.string().min(1).max(128).optional().describe('Optional message_id to reply/quote directly (check capabilities.replyMessage).'),
  silent: z.boolean().optional().describe('Send silently without notification sound where supported (Telegram, Discord).'),
  format: z.enum(['auto', 'plain']).optional().describe('auto (default): render platform Markdown/tables; plain: send literal plain text.'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional caller idempotency key for safe retries.'),
});
const IM_SEND_FILE_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  path: z.string().min(1).describe('Absolute local path to the file to send.'),
  display_name: z.string().min(1).max(255).optional().describe('Optional filename shown to recipients.'),
  caption: z.string().min(1).max(MAX_CAPTION_CHARS).optional().describe('Optional caption sent with the file.'),
  thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override.'),
  reply_to_message_id: z.string().min(1).max(128).optional().describe('Optional message_id to reply to where supported.'),
  as_document: z.boolean().optional().describe('Send media as document attachments on Telegram or Feishu.'),
  silent: z.boolean().optional().describe('Send silently without notification sound where supported (Telegram, Discord).'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional caller idempotency key.'),
});
const IM_EDIT_MESSAGE_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  message_id: z.string().min(1).max(128).describe('Message id previously returned by send_message (or read_messages for own bot messages).'),
  text: z.string().min(1).max(MAX_TEXT_CHARS).describe('Updated message body.'),
  format: z.enum(['auto', 'plain']).optional().describe('auto (default): render platform formatting; plain: send literal plain text.'),
});
const IM_DELETE_MESSAGE_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  message_id: z.string().min(1).max(128).optional().describe('Single message_id to retract.'),
  message_ids: z.array(z.string().min(1).max(128)).min(1).max(MAX_DELETE_BATCH).optional().describe('Batch of up to 20 message_ids to retract (e.g. messageIds from a chunked send_message).'),
});
const IM_SET_REACTION_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  message_id: z.string().min(1).max(128).describe('Target message_id.'),
  emoji: z.string().min(1).max(64).optional().describe('Emoji to add (or remove). Required when remove is false/omitted.'),
  remove: z.boolean().optional().describe('Set true to remove the reaction instead of adding.'),
  reaction_id: z.string().min(1).max(128).optional().describe('Optional Feishu reaction_id returned when adding a reaction (used for remove=true).'),
});
const IM_PIN_MESSAGE_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  message_id: z.string().min(1).max(128).describe('Target message_id to pin or unpin.'),
  unpin: z.boolean().optional().describe('Set true to unpin instead of pin.'),
  silent: z.boolean().optional().describe('Pin silently without notifying members (Telegram).'),
});
const IM_READ_MESSAGES_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override.'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum messages to return (1-50, default 20).'),
  cursor: z.string().min(1).max(256).optional().describe('Optional pagination cursor from a previous read_messages call.'),
});
const IM_SEND_POLL_SCHEMA = z.object({
  target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
  question: z.string().min(1).max(300).describe('Poll question text (1-300 chars).'),
  options: z.array(z.string().min(1).max(100)).min(2).max(10).describe('2 to 10 poll option labels (each 1-100 chars).'),
  allows_multiple_answers: z.boolean().optional().describe('Allow voters to select multiple options (default false).'),
  is_anonymous: z.boolean().optional().describe('Telegram only: anonymous poll (default true).'),
  duration_hours: z.number().int().min(1).max(168).optional().describe('Discord only: poll duration in hours (1-168, default 24).'),
  thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override.'),
  reply_to_message_id: z.string().min(1).max(128).optional().describe('Optional message_id to reply to.'),
  silent: z.boolean().optional().describe('Send silently without notification sound.'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional caller idempotency key for safe retries.'),
});

export function createImOutboundMcpServer(deps: ImOutboundMcpDeps): McpServer {
  const server = new McpServer({ name: 'cindy_im', version: '2.0.0' });

  const COMPANION_IM_DENIED = 'Companion tasks can only use Cindy messages (channel "cindy"), not external user IM channels.';

  async function runAuthorized<T>(
    work: (
      ctx: LiziMcpSessionContext,
      assertCurrent: () => void,
      feishuPlacement?: FeishuOutboundPlacement,
      scope?: ImOutboundCallerScope,
    ) => Promise<T>,
    options?: { allowPeerOnly?: boolean },
  ) {
    let assertCurrent: (() => void) | null = null;
    try {
      const ctx = deps.getSessionContext();
      const lease = await deps.authorizeCaller(ctx);
      assertCurrent = lease.assertCurrent;
      assertCurrent();
      const scope: ImOutboundCallerScope = lease.scope ?? 'full';
      if (scope === 'peer_only' && !options?.allowPeerOnly) {
        throw new ImOutboundError('PERMISSION_DENIED', COMPANION_IM_DENIED);
      }
      const data = await work(ctx, assertCurrent, lease.feishuPlacement, scope);
      assertCurrent();
      return jsonResult(data, (data as { ok?: boolean } | null)?.ok === false);
    } catch (error) {
      if (assertCurrent) {
        try {
          assertCurrent();
        } catch (invalidated) {
          const code = invalidated instanceof ImOutboundError ? invalidated.code : 'CALLER_CHANGED';
          const message = invalidated instanceof Error ? invalidated.message : 'Caller context changed.';
          return jsonResult({ ok: false, errorCode: code, error: message }, true);
        }
      }
      if (error instanceof ImOutboundError) {
        return jsonResult({ ok: false, errorCode: error.code, error: error.message }, true);
      }
      const message = error instanceof Error ? error.message : 'Unexpected IM outbound error.';
      return jsonResult({ ok: false, errorCode: 'IM_OUTBOUND_FAILED', error: message }, true);
    }
  }

  server.registerTool(
    'list_targets',
    {
      description: 'List reachable Cindy message contacts (channel "cindy") and connected IM chats (Telegram, Feishu/Lark, Discord, Slack, WeCom, DingTalk, WeChat). Call first to obtain target_id, per-target capabilities (edit/delete/react/pin/read/poll), and per-channel formatting guidance (including native table support). Cindy messages go to the other person\'s Cindy, not to the person directly.',
      inputSchema: IM_LIST_TARGETS_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    ({ channel, transport, query, refresh }) =>
      runAuthorized(async (_ctx, assertCurrent, _feishuPlacement, scope) => {
        if (scope === 'peer_only') {
          if ((channel && channel !== PEER_OUTBOUND_CHANNEL) || transport === 'official') {
            throw new ImOutboundError('PERMISSION_DENIED', COMPANION_IM_DENIED);
          }
          const peer = deps.peer ? await deps.peer.list(query) : null;
          return {
            ok: true,
            targets: peer?.targets ?? [],
            channels: peer ? [peer.channel] : [],
          };
        }
        const res: ImOutboundListResult = channel === PEER_OUTBOUND_CHANNEL
          ? { targets: [], channels: [] }
          : await deps.adapter.listTargets(
            {
              ...(channel ? { channel } : {}),
              ...(transport ? { transport } : {}),
              ...(query ? { query } : {}),
              ...(refresh !== undefined ? { refresh } : {}),
            },
            assertCurrent,
          );
        const channels = res.channels.map((entry) => ({
          ...entry,
          formatting: entry.formatting ?? (
            entry.transport === 'official'
              ? officialChannelFormatting(entry.channel)
              : entry.channel === 'slack'
                ? { ...IM_CHANNEL_FORMATTING.slack, max_file_mb: INLINE_FILE_BYTES / (1024 * 1024) }
                : IM_CHANNEL_FORMATTING[entry.channel]
          ),
        }));
        const peer = deps.peer && (!channel || channel === PEER_OUTBOUND_CHANNEL) && transport !== 'official'
          ? await deps.peer.list(query)
          : null;
        return {
          ok: true, ...res,
          targets: [...res.targets, ...(peer?.targets ?? [])],
          channels: [...channels, ...(peer ? [peer.channel] : [])],
        };
      }, { allowPeerOnly: true }),
  );

  server.registerTool(
    'send_message',
    {
      description: 'Send a message to an IM or Cindy message target_id returned by list_targets. Follow the target channel formatting guide returned in list_targets (channels[].formatting): send native Markdown tables directly on platforms with supports_tables=true (such as Telegram and Feishu) — do NOT convert tables to bullet lists. External writes require approval. Never blindly retry DELIVERY_UNKNOWN without checking the chat.',
      inputSchema: IM_SEND_MESSAGE_SCHEMA,
    },
    ({ target_id, text, thread_id, reply_to_message_id, silent, format, idempotency_key }) =>
      runAuthorized(async (ctx, assertCurrent, feishuPlacement, scope) => {
        const trimmed = text.trim();
        if (!trimmed) {
          throw new ImOutboundError('INVALID_ARGS', 'text must be non-empty.');
        }
        if (isPeerTargetId(target_id)) {
          if (!deps.peer || !ctx.sessionId) throw new ImOutboundError('CHANNEL_UNAVAILABLE', 'Cindy messages are not available in this task.');
          return deps.peer.send({
            targetId: target_id,
            text: trimmed,
            sessionId: ctx.sessionId,
            ...(reply_to_message_id?.trim() ? { replyToMessageId: reply_to_message_id.trim() } : {}),
            idempotencyKey: idempotency_key?.trim(),
          }, assertCurrent);
        }
        if (scope === 'peer_only') {
          throw new ImOutboundError('PERMISSION_DENIED', COMPANION_IM_DENIED);
        }
        const target = requireTarget(target_id);
        const effectiveThreadId = thread_id?.trim() || target.threadId;
        return deps.adapter.sendMessage(
          target,
          {
            text: format === 'plain' ? text : trimmed,
            threadId: effectiveThreadId,
            ...(reply_to_message_id?.trim() ? { replyToMessageId: reply_to_message_id.trim() } : {}),
            ...(silent !== undefined ? { silent } : {}),
            ...(format ? { format } : {}),
            idempotencyKey: idempotency_key?.trim() || randomUUID(),
            ...(feishuPlacement ? { feishuPlacement } : {}),
          },
          assertCurrent,
        );
      }, { allowPeerOnly: true }),
  );

  server.registerTool(
    'send_file',
    {
      description: 'Send an authorized local file to an IM target_id returned by list_targets. Check formatting.max_file_mb (MiB) for that channel and transport. A null limit means the platform decides. Destination restrictions may apply. Remote SSH host paths are not supported.',
      inputSchema: IM_SEND_FILE_SCHEMA,
    },
    ({ target_id, path: rawPath, display_name, caption, thread_id, reply_to_message_id, as_document, silent, idempotency_key }) =>
      runAuthorized(async (ctx, assertCurrent, feishuPlacement) => {
        const target = requireTarget(target_id);
        if (ctx.remoteHostId) {
          throw new ImOutboundError('FILE_HOST_UNAVAILABLE', 'Sending files from a remote SSH host is not supported.');
        }
        if (!path.isAbsolute(rawPath)) {
          throw new ImOutboundError('FILE_PATH_NOT_ABSOLUTE', 'File path must be absolute.');
        }

        const rejectFileError = (error: unknown): never => {
          assertCurrent();
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            throw new ImOutboundError('FILE_NOT_FOUND', 'Target file does not exist.');
          }
          if (code === 'EACCES' || code === 'EPERM') {
            throw new ImOutboundError('FILE_ACCESS_DENIED', 'Permission denied reading file.');
          }
          throw new ImOutboundError('FILE_READ_FAILED', 'Failed to read local file.');
        };

        const realFile = await fs.realpath(rawPath).catch(rejectFileError);
        assertCurrent();
        const root = ctx.workingDir ? await fs.realpath(ctx.workingDir).catch(rejectFileError) : null;
        assertCurrent();
        const relative = root ? path.relative(root, realFile) : '..';
        const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
        if (outside && !(await deps.authorizeFile(ctx, realFile))) {
          throw new ImOutboundError('FILE_ACCESS_DENIED', 'File path is outside the authorized task directories.');
        }
        assertCurrent();

        const maxBytes = deps.adapter.maxFileBytes?.(target) ?? maxFileBytesFor(target);
        const displayLimit = maxBytes === TELEGRAM_LOCAL_LIMIT ? '2,000 MB' : maxBytes === ATTACHMENT_LIMITS.slack ? '1 GB' : maxBytes === null ? null : (maxBytes / (1024 * 1024)) + ' MiB';
        const maxBytesBig = BigInt(maxBytes ?? Number.MAX_SAFE_INTEGER);
        const sizeError = target.channel === 'discord'
          ? 'Send a non-empty file below the destination limit. The whole Discord request must fit within 25 MiB.'
          : displayLimit ? `File must be a non-empty regular file up to ${displayLimit}.`
            : 'File must be a non-empty regular file with a safely representable size.';
        const stat = await fs.stat(realFile, { bigint: true }).catch(rejectFileError);
        assertCurrent();
        if (!stat.isFile() || stat.size <= 0n || stat.size > maxBytesBig) {
          throw new ImOutboundError(
            'FILE_EMPTY_OR_TOO_LARGE',
            sizeError,
          );
        }

        const handle = await fs
          .open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
          .catch(rejectFileError);
        const sourceName = path.basename(realFile);
        const fileName = mediaDisplayName(sourceName, sanitizeDisplayName(display_name ?? sourceName));
        const mimeType = inferMimeType(sourceName);
        const effectiveThreadId = thread_id?.trim() || target.threadId;

        const send = (bytes: Buffer, fileStream?: OutboundFileStream) => deps.adapter.sendFile(
          target,
          {
            bytes, ...(fileStream ? { fileStream } : {}),
            fileName,
            mimeType,
            ...(caption?.trim() ? { caption: caption.trim() } : {}),
            threadId: effectiveThreadId,
            ...(reply_to_message_id?.trim() ? { replyToMessageId: reply_to_message_id.trim() } : {}),
            ...(as_document !== undefined ? { asDocument: as_document } : {}),
            ...(silent !== undefined ? { silent } : {}),
            idempotencyKey: idempotency_key?.trim() || randomUUID(),
            ...(feishuPlacement ? { feishuPlacement } : {}),
          },
          assertCurrent,
        );
        let bytes: Buffer;
        let sendingStream = false;
        try {
          const opened = await handle.stat({ bigint: true });
          assertCurrent();
          if (
            !opened.isFile() ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino ||
            (await fs.realpath(realFile)) !== realFile
          ) {
            throw new ImOutboundError('FILE_ACCESS_DENIED', 'File changed during preflight verification.');
          }
          if (opened.size <= 0n || opened.size > maxBytesBig) {
            throw new ImOutboundError(
              'FILE_EMPTY_OR_TOO_LARGE',
              sizeError,
            );
          }
          const canStream = ((target.channel === 'slack' || target.channel === 'telegram') && target.transport === 'official') ||
            (target.channel === 'wechat' && target.transport === 'personal');
          if (canStream && opened.size > BigInt(INLINE_FILE_BYTES)) {
            const stream = await outboundFileStream(handle, Number(opened.size), assertCurrent);
            assertCurrent();
            sendingStream = true;
            return await send(Buffer.alloc(0), stream);
          }
          bytes = Buffer.alloc(Number(opened.size));
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            assertCurrent();
            if (!bytesRead) {
              throw new ImOutboundError('FILE_READ_FAILED', 'Unexpected EOF while reading file.');
            }
            offset += bytesRead;
          }
        } catch (error) {
          assertCurrent();
          if (error instanceof ImOutboundError) throw error;
          if (sendingStream) throw new ImOutboundError('DELIVERY_UNKNOWN', 'Check the destination chat before resending this file.');
          rejectFileError(error);
        } finally {
          await handle.close().catch(() => undefined);
        }
        assertCurrent();

        return send(bytes!);
      }),
  );

  server.registerTool(
    'edit_message',
    {
      description: 'Edit an existing bot-sent message in place (check capabilities.editMessage in list_targets). Preserves group attribution where required.',
      inputSchema: IM_EDIT_MESSAGE_SCHEMA,
    },
    ({ target_id, message_id, text, format }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = requireTarget(target_id);
        const trimmedMsgId = message_id.trim();
        const trimmedText = text.trim();
        if (!trimmedMsgId || !trimmedText) {
          throw new ImOutboundError('INVALID_ARGS', 'message_id and text must be non-empty.');
        }
        return deps.adapter.editMessage(
          target,
          {
            messageId: trimmedMsgId,
            text: format === 'plain' ? text : trimmedText,
            ...(format ? { format } : {}),
          },
          assertCurrent,
        );
      }),
  );

  server.registerTool(
    'delete_message',
    {
      description: 'Retract/delete one or more bot-sent messages (up to 20 per call, e.g. all messageIds from a multi-chunk send). Check capabilities.deleteMessage in list_targets.',
      inputSchema: IM_DELETE_MESSAGE_SCHEMA,
      annotations: { destructiveHint: true },
    },
    ({ target_id, message_id, message_ids }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = requireTarget(target_id);
        const rawList = [
          ...(message_id ? [message_id] : []),
          ...(message_ids ?? []),
        ];
        const uniqueIds: string[] = [];
        const seen = new Set<string>();
        for (const item of rawList) {
          const trimmed = item.trim();
          if (!trimmed || seen.has(trimmed)) continue;
          seen.add(trimmed);
          uniqueIds.push(trimmed);
        }
        if (uniqueIds.length === 0) {
          throw new ImOutboundError('INVALID_ARGS', 'Provide message_id or non-empty message_ids.');
        }
        if (uniqueIds.length > MAX_DELETE_BATCH) {
          throw new ImOutboundError('INVALID_ARGS', `At most ${MAX_DELETE_BATCH} message_ids can be deleted per call.`);
        }
        return deps.adapter.deleteMessage(target, { messageIds: uniqueIds }, assertCurrent);
      }),
  );

  server.registerTool(
    'set_reaction',
    {
      description: 'Add or remove an emoji reaction on a message (check capabilities.reactions in list_targets). Note: Feishu uses uppercase emoji_type tokens (e.g. THUMBSUP, OK, SMILE); Telegram/Discord use Unicode emoji; Slack uses shortcode names without colons (e.g. thumbsup).',
      inputSchema: IM_SET_REACTION_SCHEMA,
    },
    ({ target_id, message_id, emoji, remove, reaction_id }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = requireTarget(target_id);
        const trimmedMsgId = message_id.trim();
        const trimmedEmoji = emoji?.trim();
        const trimmedReactionId = reaction_id?.trim();
        if (!trimmedMsgId) {
          throw new ImOutboundError('INVALID_ARGS', 'message_id must be non-empty.');
        }
        if (remove !== true && !trimmedEmoji) {
          throw new ImOutboundError('INVALID_ARGS', 'emoji is required when adding a reaction.');
        }
        return deps.adapter.setReaction(
          target,
          {
            messageId: trimmedMsgId,
            ...(trimmedEmoji ? { emoji: trimmedEmoji } : {}),
            ...(remove !== undefined ? { remove } : {}),
            ...(trimmedReactionId ? { reactionId: trimmedReactionId } : {}),
          },
          assertCurrent,
        );
      }),
  );

  server.registerTool(
    'pin_message',
    {
      description: 'Pin or unpin a message in a chat (check capabilities.pinMessage in list_targets). In group chats the bot may require admin / manage-messages permissions.',
      inputSchema: IM_PIN_MESSAGE_SCHEMA,
    },
    ({ target_id, message_id, unpin, silent }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = requireTarget(target_id);
        const trimmedMsgId = message_id.trim();
        if (!trimmedMsgId) {
          throw new ImOutboundError('INVALID_ARGS', 'message_id must be non-empty.');
        }
        return deps.adapter.pinMessage(
          target,
          {
            messageId: trimmedMsgId,
            ...(unpin !== undefined ? { unpin } : {}),
            ...(silent !== undefined ? { silent } : {}),
          },
          assertCurrent,
        );
      }),
  );

  server.registerTool(
    'read_messages',
    {
      description: 'Read recent messages from a Cindy message target_id (channel "cindy") or IM target_id (live API on Cindy/Feishu/Discord/Slack; local group window cache on Telegram/WeCom/DingTalk). Check capabilities.readMessages in list_targets.',
      inputSchema: IM_READ_MESSAGES_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    ({ target_id, thread_id, limit, cursor }) =>
      runAuthorized(async (_ctx, assertCurrent, _feishuPlacement, scope) => {
        if (isPeerTargetId(target_id)) {
          if (!deps.peer) throw new ImOutboundError('CHANNEL_UNAVAILABLE', 'Cindy messages are not available in this task.');
          return deps.peer.readMessages(
            {
              targetId: target_id,
              limit: limit ?? 20,
              ...(cursor?.trim() ? { cursor: cursor.trim() } : {}),
            },
            assertCurrent,
          );
        }
        if (scope === 'peer_only') {
          throw new ImOutboundError('PERMISSION_DENIED', COMPANION_IM_DENIED);
        }
        const target = requireTarget(target_id);
        const effectiveThreadId = thread_id?.trim() || target.threadId;
        return deps.adapter.readMessages(
          target,
          {
            threadId: effectiveThreadId,
            limit: limit ?? 20,
            ...(cursor?.trim() ? { cursor: cursor.trim() } : {}),
          },
          assertCurrent,
        );
      }, { allowPeerOnly: true }),
  );

  server.registerTool(
    'send_poll',
    {
      description: 'Send a native poll to a chat where supported (Telegram, Discord; check capabilities.sendPoll in list_targets).',
      inputSchema: IM_SEND_POLL_SCHEMA,
    },
    ({
      target_id,
      question,
      options,
      allows_multiple_answers,
      is_anonymous,
      duration_hours,
      thread_id,
      reply_to_message_id,
      silent,
      idempotency_key,
    }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = requireTarget(target_id);
        const trimmedQuestion = question.trim();
        const cleanedOptions = options.map((opt) => opt.trim()).filter(Boolean);
        if (!trimmedQuestion || cleanedOptions.length < 2) {
          throw new ImOutboundError('INVALID_ARGS', 'Poll requires a non-empty question and at least 2 non-empty options.');
        }
        const effectiveThreadId = thread_id?.trim() || target.threadId;
        return deps.adapter.sendPoll(
          target,
          {
            question: trimmedQuestion,
            options: cleanedOptions,
            ...(allows_multiple_answers !== undefined ? { allowsMultipleAnswers: allows_multiple_answers } : {}),
            ...(is_anonymous !== undefined ? { isAnonymous: is_anonymous } : {}),
            ...(duration_hours !== undefined ? { durationHours: duration_hours } : {}),
            ...(reply_to_message_id?.trim() ? { replyToMessageId: reply_to_message_id.trim() } : {}),
            ...(silent !== undefined ? { silent } : {}),
            threadId: effectiveThreadId,
            idempotencyKey: idempotency_key?.trim() || randomUUID(),
          },
          assertCurrent,
        );
      }),
  );

  return server;
}
