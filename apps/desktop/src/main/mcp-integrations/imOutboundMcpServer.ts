/**
 * Unified cross-platform IM outbound MCP server (`cindy_im`).
 *
 * Pure, Electron-free module: caller authorization, file path authorization, and
 * personal/official IM transport adapters are injected so unit tests run directly
 * without Electron or network access.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LiziMcpSessionContext } from '@cindy/mcps';

export const IM_OUTBOUND_CHANNELS = [
  'telegram',
  'feishu',
  'discord',
  'wecom',
  'dingtalk',
  'wechat',
] as const;
export type ImOutboundChannel = (typeof IM_OUTBOUND_CHANNELS)[number];

export const IM_OUTBOUND_TRANSPORTS = ['personal', 'official'] as const;
export type ImOutboundTransport = (typeof IM_OUTBOUND_TRANSPORTS)[number];

export const IM_OUTBOUND_TARGET_KINDS = ['dm', 'group', 'channel'] as const;
export type ImOutboundTargetKind = (typeof IM_OUTBOUND_TARGET_KINDS)[number];

const CHANNEL_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_CHANNELS);
const TRANSPORT_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_TRANSPORTS);
const KIND_SET: ReadonlySet<string> = new Set(IM_OUTBOUND_TARGET_KINDS);

const MAX_TEXT_CHARS = 32_000;
const MAX_CAPTION_CHARS = 1_024;
const MAX_FILE_BYTES_DEFAULT = 20 * 1024 * 1024;
const MAX_FILE_BYTES_DISCORD = 8 * 1024 * 1024;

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
}

export interface ImOutboundChannelStatus {
  channel: ImOutboundChannel;
  transport: ImOutboundTransport;
  available: boolean;
  reason?: string;
  incomplete?: boolean;
  note?: string;
}

export interface ImOutboundListResult {
  targets: ImOutboundTargetEntry[];
  channels: ImOutboundChannelStatus[];
  note?: string;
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
    }
  | {
      ok: false;
      errorCode: string;
      error: string;
      retryable?: boolean;
    };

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
    feishuOpenId: string | null;
    imUserId: string | null;
    botId: string | null;
  } | null;
  channelScope: {
    companion: boolean;
    chatKind: 'direct' | 'group';
    requesterIsOwner: boolean;
  } | null;
  hasGroupHistoryAccess: boolean;
  hookExternalKeys: readonly string[];
}

const ORDINARY_OWNER_SOURCES = new Set([
  'desktop',
  'scheduler',
  'plugin',
  'cindy-make',
  'learn',
]);

const DIRECT_IM_SOURCES = new Set([
  'telegram',
  'feishu',
  'discord',
  'discord-hook',
  'wecom',
  'dingtalk',
  'wechat',
  'imessage',
]);

const OFFICIAL_DM_KEY_RE = /^(telegram|feishu|discord):dm:/;

/**
 * Pure fail-closed caller policy for `cindy_im`.
 * Allows ordinary owner tasks and owner DM IM sessions; blocks group/channel turns
 * (even owner-triggered), non-owner turns, companion tasks, shared guests, and X/Slack lanes.
 */
export function evaluateImOutboundCallerPolicy(
  facts: ImOutboundCallerFacts,
): { allowed: true } | { allowed: false; code: string; message: string } {
  const { sessionRow, channelScope, hasGroupHistoryAccess, hookExternalKeys } = facts;
  if (!sessionRow) {
    return { allowed: false, code: 'CALLER_UNAVAILABLE', message: 'Active task session could not be verified.' };
  }
  if (!['active', 'archived'].includes(sessionRow.status)) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: 'Task session is not eligible for IM outbound messaging.' };
  }
  if (sessionRow.botId !== null) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: 'Companion tasks cannot use the owner IM outbound tool.' };
  }
  if (hasGroupHistoryAccess) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: 'Group chat turns cannot send cross-channel IM messages.' };
  }
  if (channelScope !== null) {
    if (channelScope.companion) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'Companion turns cannot use the owner IM outbound tool.' };
    }
    if (channelScope.chatKind === 'group') {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'Group chat turns cannot send cross-channel IM messages.' };
    }
    if (!channelScope.requesterIsOwner) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'Only the Cindy owner can send outbound IM messages.' };
    }
  }
  for (const key of hookExternalKeys) {
    if (!OFFICIAL_DM_KEY_RE.test(key)) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'Sessions bound to a group or public channel cannot send cross-channel IM messages.' };
    }
  }
  if (ORDINARY_OWNER_SOURCES.has(sessionRow.source)) {
    return { allowed: true };
  }
  if (DIRECT_IM_SOURCES.has(sessionRow.source)) {
    if (sessionRow.feishuOpenId?.startsWith('g/')) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'Feishu group sessions cannot send cross-channel IM messages.' };
    }
    if (sessionRow.imUserId && (sessionRow.imUserId.startsWith('g/') || sessionRow.imUserId.startsWith('group/'))) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: 'IM group sessions cannot send cross-channel IM messages.' };
    }
    return { allowed: true };
  }
  return { allowed: false, code: 'PERMISSION_DENIED', message: `Session source "${sessionRow.source}" is not allowed to send outbound IM messages.` };
}

export interface ImOutboundAdapter {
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
      idempotencyKey: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
  sendFile(
    target: ParsedImTargetId,
    params: {
      bytes: Buffer;
      fileName: string;
      mimeType: string;
      caption?: string;
      threadId: string | null;
      idempotencyKey: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
}

export interface ImOutboundMcpDeps {
  getSessionContext(): LiziMcpSessionContext;
  /**
   * Must fail closed on companions, group/channel turns, non-owner turns,
   * shared guests, missing sessions, stale sessionInstanceId, and account switches.
   */
  authorizeCaller(context: LiziMcpSessionContext): Promise<{ assertCurrent(): void }>;
  authorizeFile(context: LiziMcpSessionContext, realFilePath: string): Promise<boolean>;
  adapter: ImOutboundAdapter;
}

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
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
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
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
  return base.length > 0 ? base.slice(0, 200) : 'attachment';
}

function jsonResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    ...(isError ? { isError: true } : {}),
  };
}

function maxFileBytesFor(channel: ImOutboundChannel): number {
  return channel === 'discord' ? MAX_FILE_BYTES_DISCORD : MAX_FILE_BYTES_DEFAULT;
}

export function createImOutboundMcpServer(deps: ImOutboundMcpDeps): McpServer {
  const server = new McpServer({ name: 'cindy_im', version: '1.0.0' });

  async function runAuthorized<T>(
    work: (ctx: LiziMcpSessionContext, assertCurrent: () => void) => Promise<T>,
  ) {
    let assertCurrent: (() => void) | null = null;
    try {
      const ctx = deps.getSessionContext();
      const lease = await deps.authorizeCaller(ctx);
      assertCurrent = lease.assertCurrent;
      assertCurrent();
      const data = await work(ctx, assertCurrent);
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

  server.tool(
    'list_targets',
    'List sendable IM chats across connected personal and official Cindy bots (Telegram, Feishu/Lark, Discord, WeCom, DingTalk, WeChat). Call first to obtain target_id.',
    {
      channel: z.enum(IM_OUTBOUND_CHANNELS).optional().describe('Filter by IM platform.'),
      transport: z.enum(IM_OUTBOUND_TRANSPORTS).optional().describe('Filter by personal or official bot.'),
      query: z.string().min(1).max(128).optional().describe('Case-insensitive substring match on chat name or id.'),
      refresh: z.boolean().optional().describe('Bypass short-lived target/membership caches.'),
    },
    { readOnlyHint: true, destructiveHint: false },
    ({ channel, transport, query, refresh }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const res = await deps.adapter.listTargets(
          {
            ...(channel ? { channel } : {}),
            ...(transport ? { transport } : {}),
            ...(query ? { query } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
          },
          assertCurrent,
        );
        return { ok: true, ...res };
      }),
  );

  server.tool(
    'send_message',
    'Send a text or Markdown message to an IM target_id returned by list_targets. External writes require approval. Never blindly retry DELIVERY_UNKNOWN without checking the chat.',
    {
      target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
      text: z.string().min(1).max(MAX_TEXT_CHARS).describe('Message body (Markdown supported where the platform supports it).'),
      thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override when sending into a thread.'),
      idempotency_key: z.string().min(1).max(128).optional().describe('Optional caller idempotency key for safe retries.'),
    },
    ({ target_id, text, thread_id, idempotency_key }) =>
      runAuthorized(async (_ctx, assertCurrent) => {
        const target = parseImTargetId(target_id);
        if (!target) {
          throw new ImOutboundError('INVALID_TARGET_ID', 'target_id is invalid; call list_targets first.');
        }
        const trimmed = text.trim();
        if (!trimmed) {
          throw new ImOutboundError('INVALID_ARGS', 'text must be non-empty.');
        }
        const effectiveThreadId = thread_id?.trim() || target.threadId;
        return deps.adapter.sendMessage(
          target,
          {
            text: trimmed,
            threadId: effectiveThreadId,
            idempotencyKey: idempotency_key?.trim() || randomUUID(),
          },
          assertCurrent,
        );
      }),
  );

  server.tool(
    'send_file',
    'Send an authorized local file (up to 20 MiB, or 8 MiB on Discord) to an IM target_id returned by list_targets. Remote SSH host paths are not supported.',
    {
      target_id: z.string().min(1).max(512).describe('Exact target_id returned by list_targets.'),
      path: z.string().min(1).describe('Absolute local path to the file to send.'),
      display_name: z.string().min(1).max(255).optional().describe('Optional filename shown to recipients.'),
      caption: z.string().min(1).max(MAX_CAPTION_CHARS).optional().describe('Optional caption sent with the file.'),
      thread_id: z.string().min(1).max(128).optional().describe('Optional topic/thread id override.'),
      idempotency_key: z.string().min(1).max(128).optional().describe('Optional caller idempotency key.'),
    },
    ({ target_id, path: rawPath, display_name, caption, thread_id, idempotency_key }) =>
      runAuthorized(async (ctx, assertCurrent) => {
        const target = parseImTargetId(target_id);
        if (!target) {
          throw new ImOutboundError('INVALID_TARGET_ID', 'target_id is invalid; call list_targets first.');
        }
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

        const maxBytes = maxFileBytesFor(target.channel);
        const stat = await fs.stat(realFile).catch(rejectFileError);
        assertCurrent();
        if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
          throw new ImOutboundError(
            'FILE_EMPTY_OR_TOO_LARGE',
            `File must be a non-empty regular file up to ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
          );
        }

        const handle = await fs
          .open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
          .catch(rejectFileError);
        let bytes: Buffer;
        try {
          const opened = await handle.stat();
          assertCurrent();
          if (
            !opened.isFile() ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino ||
            (await fs.realpath(realFile)) !== realFile
          ) {
            throw new ImOutboundError('FILE_ACCESS_DENIED', 'File changed during preflight verification.');
          }
          if (opened.size <= 0 || opened.size > maxBytes) {
            throw new ImOutboundError(
              'FILE_EMPTY_OR_TOO_LARGE',
              `File must be a non-empty regular file up to ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
            );
          }
          bytes = Buffer.alloc(opened.size);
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
          rejectFileError(error);
        } finally {
          await handle.close().catch(() => undefined);
        }
        assertCurrent();

        const fileName = sanitizeDisplayName(display_name ?? path.basename(realFile));
        const mimeType = inferMimeType(fileName);
        const effectiveThreadId = thread_id?.trim() || target.threadId;

        return deps.adapter.sendFile(
          target,
          {
            bytes: bytes!,
            fileName,
            mimeType,
            ...(caption?.trim() ? { caption: caption.trim() } : {}),
            threadId: effectiveThreadId,
            idempotencyKey: idempotency_key?.trim() || randomUUID(),
          },
          assertCurrent,
        );
      }),
  );

  return server;
}
