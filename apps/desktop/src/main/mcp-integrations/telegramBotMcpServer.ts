import { promises as fs } from 'node:fs';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { LiziMcpSessionContext } from '@cindy/mcps';
import { TELEGRAM_OUTBOUND_MEDIA, TelegramApiError, type TgMessage } from '@cindy/im';

import { createLogger } from '../logger.js';
import {
  readChannelToolScope,
  readTelegramReplyMediaScope,
  type TelegramReplyMediaScope,
  type TelegramToolScope,
} from '../im/shared/channelToolScope';

const log = createLogger('mcp/cindy_telegram_bot');

export interface TelegramBotMcpDeps {
  getSessionContext(): LiziMcpSessionContext;
  captureScopeGuard?(
    context: LiziMcpSessionContext,
    scope: TelegramToolScope | TelegramReplyMediaScope,
  ): () => void;
  authorizeFile?(
    context: LiziMcpSessionContext,
    file: string,
    operation: 'read' | 'write',
  ): Promise<boolean>;
}

const HARD_BLOCKED_METHODS: ReadonlySet<string> = new Set([
  'getUpdates',
  'setWebhook',
  'deleteWebhook',
  'getWebhookInfo',
  'logOut',
  'close',
]);

const GUEST_ALLOWED_METHOD_RE =
  /^(get[A-Z]\w*|send[A-Z]\w*|copyMessages?|forwardMessages?|editMessage\w*|setMessageReaction|answer\w*|stopPoll|stopMessageLiveLocation)$/;

const DOWNLOAD_SUBDIR = 'telegram-downloads';
const MESSAGE_TEXT_MAX_CHARS = 4096;
const CAPTION_MAX_CHARS = 1024;
const POLL_QUESTION_MAX_CHARS = 300;
const POLL_OPTION_MAX_CHARS = 100;
const ECHO_TEXT_MAX_CHARS = 2_000;

function result(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

function noScope() {
  return result(
    {
      ok: false,
      errorCode: 'NO_ACTIVE_TELEGRAM_SCOPE',
      error: '该工具只在由 Telegram 消息触发、且仍在进行中的轮次里可用。',
    },
    true,
  );
}

function denied(error: string) {
  return result({ ok: false, errorCode: 'PERMISSION_DENIED', error }, true);
}

function stillCurrent(assertCurrent: () => void): boolean {
  try {
    assertCurrent();
    return true;
  } catch {
    return false;
  }
}

function failure(err: unknown, method: string) {
  if (err instanceof TelegramApiError) {
    return result(
      {
        ok: false,
        errorCode: 'TELEGRAM_API_ERROR',
        method,
        error_code: err.errorCode,
        description: err.message,
        ...(err.retryAfterSec !== undefined ? { retry_after: err.retryAfterSec } : {}),
      },
      true,
    );
  }
  const structuredCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  if (/^[A-Z][A-Z0-9_]*$/.test(structuredCode)) {
    return result({ ok: false, errorCode: structuredCode, error: structuredCode, method }, true);
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/^[A-Z_]+(:\d+)?$/.test(message)) {
    return result({ ok: false, errorCode: message.split(':')[0], error: message, method }, true);
  }
  log.warn(`cindy_telegram_bot ${method} failed: ${message}`);
  return result({ ok: false, errorCode: 'INTERNAL', error: '调用失败, 请稍后重试。', method }, true);
}

function isTgMessage(value: unknown): value is TgMessage {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as TgMessage).message_id === 'number' &&
    !!(value as TgMessage).chat &&
    typeof (value as TgMessage).chat.id === 'number'
  );
}

function nativeMessageId(value: string | undefined, fallback: string): number | null {
  const raw = (value ?? '').trim() || fallback;
  if (!raw) return null;
  const native = raw.includes('|') ? raw.split('|')[1] : raw;
  return /^\d+$/.test(native) ? Number(native) : null;
}

function echoOutbound(scope: TelegramToolScope, text: string, sent: unknown, fileNames?: string[]): void {
  if (!isTgMessage(sent)) return;
  try {
    scope.im.recordOutboundEcho(scope.laneUserId, text.slice(0, ECHO_TEXT_MAX_CHARS), sent, fileNames);
  } catch (err) {
    log.warn(`outbound echo failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function sentPayload(scope: TelegramToolScope, sent: unknown) {
  if (!isTgMessage(sent)) return { ok: true, result: sent };
  return {
    ok: true,
    messageId: `${sent.chat.id}|${sent.message_id}`,
    message_id: sent.message_id,
    chat_id: String(sent.chat.id),
    ...(scope.threadId ? { message_thread_id: Number(scope.threadId) } : {}),
  };
}

function replyParams(scope: TelegramToolScope, replyTo: string | undefined) {
  const id = replyTo === undefined ? null : nativeMessageId(replyTo, '');
  if (replyTo !== undefined && id === null) return 'INVALID';
  return id === null ? {} : { reply_parameters: { message_id: id, allow_sending_without_reply: true } };
}

function withinDir(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function realPathWithinDir(workingDir: string | undefined, candidate: string): Promise<string | null> {
  if (!workingDir) return null;
  try {
    const [rootReal, fileReal] = await Promise.all([fs.realpath(workingDir), fs.realpath(candidate)]);
    return withinDir(rootReal, fileReal) ? fileReal : null;
  } catch {
    return null;
  }
}

async function describeChat(scope: TelegramToolScope, assertCurrent: () => void) {
  assertCurrent();
  const api = scope.im.getBotApi();
  if (!api) throw new Error('NOT_CONNECTED');
  const chat = await api.call<Record<string, unknown>>('getChat', { chat_id: scope.chatId });
  assertCurrent();
  const payload: Record<string, unknown> = {
    ok: true,
    chat,
    bot: { id: scope.im.getBotId(), username: scope.im.getBotUsername() },
    ...(scope.threadId ? { message_thread_id: Number(scope.threadId) } : {}),
  };
  if (scope.chatKind === 'group') {
    const [count, admins] = await Promise.allSettled([
      api.call<number>('getChatMemberCount', { chat_id: scope.chatId }),
      api.call<Array<{ status: string; user: { id: number; first_name: string; username?: string; is_bot: boolean } }>>(
        'getChatAdministrators',
        { chat_id: scope.chatId },
      ),
    ]);
    assertCurrent();
    if (count.status === 'fulfilled') payload.member_count = count.value;
    if (admins.status === 'fulfilled') {
      payload.administrators = admins.value.map((a) => ({
        status: a.status,
        id: a.user.id,
        name: a.user.first_name,
        ...(a.user.username ? { username: a.user.username } : {}),
        is_bot: a.user.is_bot,
      }));
    }
  }
  return payload;
}

const TELEGRAM_SEND_TEXT_SCHEMA = z.object({
  text: z.string().min(1).max(MESSAGE_TEXT_MAX_CHARS).describe('消息正文; 默认纯文本'),
  parse_mode: z
    .enum(['HTML', 'MarkdownV2'])
    .optional()
    .describe('格式化模式; 不传为纯文本。HTML 支持 <b> <i> <code> <pre> <a href>; 格式错误 Telegram 会拒收'),
  reply_to_message_id: z
    .string()
    .optional()
    .describe('回复哪条消息(message_id); 不传则不作为回复'),
  disable_notification: z.boolean().optional(),
});
const TELEGRAM_SEND_MEDIA_SCHEMA = z.object({
  kind: z.enum(Object.keys(TELEGRAM_OUTBOUND_MEDIA) as [string, ...string[]]).describe(
    'photo | document | video | audio | voice | animation | sticker | video_note',
  ),
  path: z.string().optional().describe('本地文件绝对路径'),
  url: z.string().url().optional().describe('公网 URL(Telegram 服务器直接拉取)'),
  file_id: z.string().optional().describe('Telegram file_id(对方发过的文件可直接转发)'),
  caption: z.string().max(CAPTION_MAX_CHARS).optional().describe('说明文字(贴纸 / 圆形视频不支持)'),
  reply_to_message_id: z.string().optional(),
});
const TELEGRAM_SEND_POLL_SCHEMA = z.object({
  question: z.string().min(1).max(POLL_QUESTION_MAX_CHARS),
  options: z.array(z.string().min(1).max(POLL_OPTION_MAX_CHARS)).min(2).max(10),
  is_anonymous: z.boolean().optional().describe('默认 true(匿名)'),
  allows_multiple_answers: z.boolean().optional(),
  type: z.enum(['regular', 'quiz']).optional(),
  correct_option_id: z.number().int().min(0).max(9).optional().describe('quiz 的正确选项下标'),
  reply_to_message_id: z.string().optional(),
});
const TELEGRAM_SET_REACTION_SCHEMA = z.object({
  emoji: z.string().max(16).optional().describe('单个 emoji, 如 👍 ❤️ 🔥; 空或不传 = 撤掉反应'),
  message_id: z.string().optional().describe('默认 = 触发本轮的消息'),
  is_big: z.boolean().optional(),
});
const TELEGRAM_DOWNLOAD_FILE_SCHEMA = z.object({
  file_id: z.string().min(1),
  file_name: z.string().max(180).optional().describe('落盘文件名(默认取 Telegram 的文件名)'),
});
const TELEGRAM_GET_CHAT_SCHEMA = z.object({});
const TELEGRAM_PIN_MESSAGE_SCHEMA = z.object({
  message_id: z.string().optional().describe('默认 = 触发本轮的消息'),
  unpin: z.boolean().optional().describe('true = 取消置顶'),
  disable_notification: z.boolean().optional(),
});
const TELEGRAM_DELETE_MESSAGE_SCHEMA = z.object({
  message_id: z.string().min(1),
});
const TELEGRAM_CALL_API_SCHEMA = z.object({
  method: z.string().regex(/^[a-zA-Z]{2,64}$/).describe('Bot API 方法名, 如 sendLocation'),
  params: z.record(z.string(), z.unknown()).optional().describe('方法参数(JSON 对象), 与 Bot API 文档同名'),
});

export function createTelegramBotMcpServer(deps: TelegramBotMcpDeps): McpServer {
  const server = new McpServer({ name: 'cindy_telegram_bot', version: '1.0.0' });

  const captureScope = (): {
    ctx: LiziMcpSessionContext;
    scope: TelegramToolScope;
    assertCurrent: () => void;
  } | null => {
    const ctx = deps.getSessionContext();
    const scope = readChannelToolScope({
      sessionId: ctx.sessionId,
      sessionInstanceId: ctx.sessionInstanceId,
    });
    if (!(scope?.channel === 'telegram' && 'im' in scope)) return null;
    let hostGuard: (() => void) | undefined;
    try {
      scope.assertCurrent?.();
      hostGuard = deps.captureScopeGuard?.(ctx, scope);
    } catch {
      return null;
    }
    const assertCurrent = () => {
      if (
        readChannelToolScope({
          sessionId: ctx.sessionId,
          sessionInstanceId: ctx.sessionInstanceId,
        }) !== scope
      ) {
        throw new Error('TELEGRAM_SCOPE_EXPIRED');
      }
      scope.assertCurrent?.();
      hostGuard?.();
    };
    try {
      assertCurrent();
    } catch {
      return null;
    }
    return { ctx, scope, assertCurrent };
  };

  const apiOf = (scope: TelegramToolScope, assertCurrent: () => void) => {
    assertCurrent();
    const api = scope.im.getBotApi();
    if (!api) throw new Error('NOT_CONNECTED');
    return api;
  };

  server.registerTool(
    'send_text',
    {
      description: '立刻往当前 Telegram 对话发一条文字消息(正常回答直接输出即可, 会自动回到对话; 这个工具用于回答之外的即时消息、或要带 HTML 格式 / 指定回复对象时)。',
      inputSchema: TELEGRAM_SEND_TEXT_SCHEMA,
    },
    async ({ text, parse_mode, reply_to_message_id, disable_notification }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      const reply = replyParams(scope, reply_to_message_id);
      if (reply === 'INVALID') return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      try {
        const sent = await apiOf(scope, assertCurrent).call<TgMessage>('sendMessage', {
          ...scope.im.resolveSendTarget(scope.laneUserId),
          text,
          ...(parse_mode ? { parse_mode } : {}),
          ...(disable_notification ? { disable_notification: true } : {}),
          ...reply,
        });
        if (stillCurrent(assertCurrent)) echoOutbound(scope, text, sent);
        return result(sentPayload(scope, sent));
      } catch (err) {
        return failure(err, 'sendMessage');
      }
    },
  );

  server.registerTool(
    'send_media',
    {
      description: '往当前 Telegram 对话发一条媒体消息: 图片 / 文件 / 视频 / 音频 / 语音 / 动图 / 贴纸 / 圆形视频。来源三选一: 本地绝对路径(上传, 50 MB 内)、公网 URL、或 Telegram file_id(转发已有文件)。后台任务回报也支持上述类型与来源，始终发回原对话。',
      inputSchema: TELEGRAM_SEND_MEDIA_SCHEMA,
    },
    async ({ kind, path: absPath, url, file_id, caption, reply_to_message_id }) => {
      const captured = captureScope();
      const ctx = captured?.ctx ?? deps.getSessionContext();
      const replyScope = !captured ? readTelegramReplyMediaScope(ctx) : null;
      const target = captured?.scope ?? replyScope;
      if (!target) return noScope();
      let assertCurrent: () => void;
      if (captured) {
        assertCurrent = captured.assertCurrent;
      } else {
        let replyHostGuard: (() => void) | undefined;
        try {
          replyHostGuard = deps.captureScopeGuard?.(ctx, replyScope!);
        } catch {
          return noScope();
        }
        assertCurrent = () => {
          if (readTelegramReplyMediaScope(ctx) !== replyScope) {
            throw new Error('TELEGRAM_SCOPE_EXPIRED');
          }
          replyHostGuard?.();
        };
      }
      try {
        assertCurrent();
      } catch {
        return noScope();
      }
      if (reply_to_message_id !== undefined && nativeMessageId(reply_to_message_id, '') === null) {
        return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      }
      let uploadPath = absPath;
      let expectedFileIdentity: { realPath: string; dev: bigint; ino: bigint } | undefined;
      if (absPath) {
        if (ctx.remoteHostId) {
          return denied('远程会话不能发送控制端本机路径的文件。');
        }
        if (!path.isAbsolute(absPath)) {
          return result({ ok: false, errorCode: 'PATH_NOT_ABSOLUTE', error: 'path 必须是绝对路径' }, true);
        }
        const nonOwner = captured ? !captured.scope.requesterIsOwner : replyScope?.requesterIsOwner !== true;
        const within = await realPathWithinDir(ctx.workingDir, absPath);
        if (within) {
          uploadPath = within;
          try {
            const stat = await fs.stat(within, { bigint: true });
            if (!stat.isFile()) return result({ ok: false, errorCode: 'FILE_ACCESS_DENIED', error: '文件不可用于发送' }, true);
            expectedFileIdentity = { realPath: within, dev: stat.dev, ino: stat.ino };
          } catch {
            return result({ ok: false, errorCode: 'FILE_NOT_FOUND', error: '文件不可用于发送' }, true);
          }
        } else if (nonOwner) {
          return denied('非绑定用户触发的轮次只能发送当前任务工作目录内的文件。');
        } else if (deps.authorizeFile) {
          let real: string;
          let preStat: { isFile(): boolean; dev: bigint; ino: bigint };
          try {
            real = await fs.realpath(absPath);
            preStat = await fs.stat(real, { bigint: true });
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            return result(
              {
                ok: false,
                errorCode: code === 'ENOENT' || code === 'ENOTDIR' ? 'FILE_NOT_FOUND' : 'FILE_ACCESS_DENIED',
                error: '文件不可用于发送',
              },
              true,
            );
          }
          if (!preStat.isFile()) {
            return result({ ok: false, errorCode: 'FILE_ACCESS_DENIED', error: '文件不可用于发送' }, true);
          }
          try {
            assertCurrent();
          } catch (err) {
            return failure(err, TELEGRAM_OUTBOUND_MEDIA[kind as keyof typeof TELEGRAM_OUTBOUND_MEDIA]?.method ?? 'sendMedia');
          }
          const allowed = await deps.authorizeFile(ctx, real, 'read');
          if (!allowed) {
            return denied('未获授权读取当前任务工作目录外的文件。');
          }
          uploadPath = real;
          expectedFileIdentity = { realPath: real, dev: preStat.dev, ino: preStat.ino };
        }
      }
      try {
        assertCurrent();
        const sent = await target.im.sendMedia(target.laneUserId, {
          kind: kind as keyof typeof TELEGRAM_OUTBOUND_MEDIA,
          assertCurrent,
          ...(uploadPath ? { absPath: uploadPath } : {}),
          ...(expectedFileIdentity ? { expectedFileIdentity } : {}),
          ...(url ? { url } : {}),
          ...(file_id ? { fileId: file_id } : {}),
          ...(caption ? { caption } : {}),
          ...(reply_to_message_id ? { replyToMessageId: reply_to_message_id } : {}),
        });
        return result({ ok: true, messageId: sent.messageId, kind, ...(absPath ? { file: path.basename(absPath) } : {}) });
      } catch (err) {
        return failure(err, TELEGRAM_OUTBOUND_MEDIA[kind as keyof typeof TELEGRAM_OUTBOUND_MEDIA]?.method ?? 'sendMedia');
      }
    },
  );

  server.registerTool(
    'send_poll',
    {
      description: '在当前 Telegram 对话发起投票(2–10 个选项); type=quiz 时需给 correct_option_id。',
      inputSchema: TELEGRAM_SEND_POLL_SCHEMA,
    },
    async ({ question, options, is_anonymous, allows_multiple_answers, type, correct_option_id, reply_to_message_id }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      const reply = replyParams(scope, reply_to_message_id);
      if (reply === 'INVALID') return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      if (type === 'quiz' && correct_option_id === undefined) {
        return result({ ok: false, errorCode: 'INVALID_PARAMS', error: 'quiz 必须给 correct_option_id' }, true);
      }
      try {
        const sent = await apiOf(scope, assertCurrent).call<TgMessage>('sendPoll', {
          ...scope.im.resolveSendTarget(scope.laneUserId),
          question,
          options: options.map((text) => ({ text })),
          ...(is_anonymous !== undefined ? { is_anonymous } : {}),
          ...(allows_multiple_answers !== undefined ? { allows_multiple_answers } : {}),
          ...(type ? { type } : {}),
          ...(correct_option_id !== undefined ? { correct_option_id } : {}),
          ...reply,
        });
        if (stillCurrent(assertCurrent)) {
          echoOutbound(scope, `[投票] ${question}\n${options.map((o) => `• ${o}`).join('\n')}`, sent);
        }
        return result(sentPayload(scope, sent));
      } catch (err) {
        return failure(err, 'sendPoll');
      }
    },
  );

  server.registerTool(
    'set_reaction',
    {
      description: '给当前对话里的某条消息加 / 换 / 撤表情反应(emoji 为空即撤掉)。默认目标是触发本轮的那条消息。',
      inputSchema: TELEGRAM_SET_REACTION_SCHEMA,
    },
    async ({ emoji, message_id, is_big }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      const target = nativeMessageId(message_id, scope.triggerMessageId);
      if (target === null) return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      const value = emoji?.trim() ?? '';
      try {
        await apiOf(scope, assertCurrent).call('setMessageReaction', {
          chat_id: scope.chatId,
          message_id: target,
          reaction: value ? [{ type: 'emoji', emoji: value }] : [],
          ...(is_big ? { is_big: true } : {}),
        });
        return result({ ok: true, message_id: target, emoji: value || null });
      } catch (err) {
        return failure(err, 'setMessageReaction');
      }
    },
  );

  server.registerTool(
    'download_file',
    {
      description: '按 file_id 把对方发来的文件(图片 / 文档 / 语音 / 视频…)下载到当前任务目录的 telegram-downloads/ 下, 返回本地绝对路径。Bot API 限 20 MB。',
      inputSchema: TELEGRAM_DOWNLOAD_FILE_SCHEMA,
    },
    async ({ file_id, file_name }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { ctx, scope, assertCurrent } = captured;
      if (ctx.remoteHostId) {
        return denied('远程会话不能把文件下载到控制端本机目录。');
      }
      const workingDir = ctx.workingDir;
      if (!workingDir) return result({ ok: false, errorCode: 'NO_WORKING_DIR' }, true);
      if (file_name !== undefined) {
        const trimmedName = file_name.trim();
        if (!trimmedName || trimmedName === '.' || trimmedName === '..' || /[/\\]/.test(trimmedName)) {
          return result({ ok: false, errorCode: 'INVALID_ARGS', error: 'file_name 不能包含路径分隔符或相对路径。' }, true);
        }
      }
      let destDir: string;
      let workDirReal: string;
      try {
        workDirReal = await fs.realpath(workingDir);
        const candidateDest = path.join(workDirReal, DOWNLOAD_SUBDIR);
        try {
          const destLstat = await fs.lstat(candidateDest, { bigint: true });
          if (destLstat.isSymbolicLink() || !destLstat.isDirectory()) {
            return denied('下载目录不是有效的任务子目录，拒绝落盘。');
          }
          const destReal = await fs.realpath(candidateDest);
          if (!withinDir(workDirReal, destReal)) {
            return denied('下载目录超出当前任务工作目录，拒绝落盘。');
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
            return denied('无法校验下载目录，拒绝落盘。');
          }
        }
        destDir = candidateDest;
      } catch {
        return result({ ok: false, errorCode: 'NO_WORKING_DIR' }, true);
      }
      try {
        assertCurrent();
        const saved = await scope.im.downloadFile(file_id, destDir, file_name, {
          assertCurrent,
          allowedRootDir: workDirReal,
        });
        return result({ ok: true, absPath: saved.absPath, fileName: saved.fileName, size: saved.size });
      } catch (err) {
        return failure(err, 'getFile');
      }
    },
  );

  server.registerTool(
    'get_chat',
    {
      description: '读取当前 Telegram 对话的信息: 群名 / 类型 / 简介 / 成员数 / 管理员(群), 以及本 bot 的 id 与用户名。',
      inputSchema: TELEGRAM_GET_CHAT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const captured = captureScope();
      if (!captured) return noScope();
      try {
        return result(await describeChat(captured.scope, captured.assertCurrent));
      } catch (err) {
        return failure(err, 'getChat');
      }
    },
  );

  server.registerTool(
    'pin_message',
    {
      description: '在当前群置顶 / 取消置顶一条消息(需要 bot 有置顶权限; 只有绑定用户本人触发的轮次可用)。',
      inputSchema: TELEGRAM_PIN_MESSAGE_SCHEMA,
    },
    async ({ message_id, unpin, disable_notification }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      if (!scope.requesterIsOwner) return denied('置顶 / 取消置顶需要绑定用户本人触发的轮次。');
      const target = nativeMessageId(message_id, scope.triggerMessageId);
      if (target === null) return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      const method = unpin ? 'unpinChatMessage' : 'pinChatMessage';
      try {
        await apiOf(scope, assertCurrent).call(method, {
          chat_id: scope.chatId,
          message_id: target,
          ...(!unpin && disable_notification ? { disable_notification: true } : {}),
        });
        return result({ ok: true, message_id: target, pinned: !unpin });
      } catch (err) {
        return failure(err, method);
      }
    },
  );

  server.registerTool(
    'delete_message',
    {
      description: '删除当前对话里的一条消息(bot 自己发的, 或群里有删消息权限时别人发的; 只有绑定用户本人触发的轮次可用)。',
      inputSchema: TELEGRAM_DELETE_MESSAGE_SCHEMA,
    },
    async ({ message_id }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      if (!scope.requesterIsOwner) return denied('删除消息需要绑定用户本人触发的轮次。');
      const target = nativeMessageId(message_id, '');
      if (target === null) return result({ ok: false, errorCode: 'INVALID_MESSAGE_ID' }, true);
      try {
        await apiOf(scope, assertCurrent).call('deleteMessage', { chat_id: scope.chatId, message_id: target });
        return result({ ok: true, message_id: target, deleted: true });
      } catch (err) {
        return failure(err, 'deleteMessage');
      }
    },
  );

  server.registerTool(
    'call_api',
    {
      description: '直接调用任意 Telegram Bot API 方法(https://core.telegram.org/bots/api), 具名工具没覆盖的都走这里: sendLocation / sendContact / sendDice / sendChatAction / editMessageText / forwardMessage / getChatMember / createForumTopic / banChatMember / setChatTitle …。params 里不传 chat_id 时默认当前对话; 群轮次只能操作当前群; 非绑定用户触发只允许读取与发送类方法。',
      inputSchema: TELEGRAM_CALL_API_SCHEMA,
    },
    async ({ method, params }) => {
      const captured = captureScope();
      if (!captured) return noScope();
      const { scope, assertCurrent } = captured;
      if (HARD_BLOCKED_METHODS.has(method)) {
        return denied(`${method} 会干扰 bot 自身的连接, 不开放。`);
      }
      if (!scope.requesterIsOwner && !GUEST_ALLOWED_METHOD_RE.test(method)) {
        return denied(`${method} 属于管理类动作, 需要绑定用户本人触发的轮次。`);
      }
      const input: Record<string, unknown> = { ...(params ?? {}) };
      const ownerDm = scope.requesterIsOwner && scope.chatKind === 'direct';
      for (const key of ['chat_id', 'from_chat_id'] as const) {
        const given = input[key];
        if (given === undefined) continue;
        if (String(given) !== scope.chatId && !ownerDm) {
          return denied(`${key} 只能是当前对话(${scope.chatId}); 要操作别的 chat 请在私聊里由绑定用户发起。`);
        }
      }
      if (scope.threadId && !scope.requesterIsOwner && /^(send|copy|forward)[A-Z]/.test(method)) {
        if (input.message_thread_id !== undefined && String(input.message_thread_id) !== scope.threadId) {
          return denied(`message_thread_id 只能是当前话题(${scope.threadId})。`);
        }
        input.message_thread_id = Number(scope.threadId);
      }
      if (input.chat_id === undefined && method !== 'getMe' && !/^(get|set|delete)My[A-Z]/.test(method)) {
        const target = scope.im.resolveSendTarget(scope.laneUserId);
        input.chat_id = target.chat_id;
        if (
          target.message_thread_id !== undefined
          && input.message_thread_id === undefined
          && /^(send|copy|forward)[A-Z]/.test(method)
        ) {
          input.message_thread_id = target.message_thread_id;
        }
      }
      try {
        const api = apiOf(scope, assertCurrent);
        const value = await api.call<unknown>(method, input);
        if (stillCurrent(assertCurrent) && /^(send|copy|forward)[A-Z]/.test(method) && String(input.chat_id) === scope.chatId) {
          const text = typeof input.text === 'string' ? input.text : typeof input.caption === 'string' ? input.caption : `[${method}]`;
          if (Array.isArray(value)) {
            for (const item of value) echoOutbound(scope, text, item);
          } else {
            echoOutbound(scope, text, value);
          }
        }
        return result({ ok: true, method, result: value });
      } catch (err) {
        return failure(err, method);
      }
    },
  );

  return server;
}

export const TELEGRAM_DOWNLOAD_SUBDIR = DOWNLOAD_SUBDIR;

