/**
 * main/im/shared/channelGroupWindow.ts
 * ---------------------------------------------------------------------------
 * 个人 IM 渠道的群消息本地窗口 —— 渠道无关的那一层。
 *
 * 存储、游标、预算与栅栏都在 groupWindowCore(与官方 hook 共用); 这里只把
 * 「一个渠道的个人 bot 怎么用这张表」收成一个工厂:
 *   - provider 按 bot 命名空间: `<渠道前缀>:<botContextId>`。换绑不同 bot、或两位伙伴
 *     各自的连接在同一个群里, 窗口互不掺杂; 与官方 hook 的 provider('telegram' 等)
 *     也不重叠。
 *   - 每个渠道一份内存游标热缓存, 持久事实在 hook_group_context_cursors。
 *
 * Telegram 最早落地(telegram/groupWindow.ts 是它的薄封装, 行为不变); 企业微信与钉钉
 * 复用同一张表、同一套游标语义, 只是 provider 前缀不同(见下方两个实例)。
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import { getDbClient } from '../../localDb/client/current';
import { hookGroupMessages } from '../../localDb/schema';
import { createLogger, type Logger } from '../../logger';
import {
  assembleGroupWindowContext,
  createFenceNeutralizer,
  DEFAULT_GROUP_WINDOW_RETENTION,
  recordGroupWindowEntry,
  resetGroupWindowCursors,
  type GroupContextAssembly,
  type GroupWindowRetentionPolicy,
} from './groupWindowCore';

export interface ChannelGroupWindowEntry {
  botId: string;
  chatId: string;
  threadId: string;
  messageId: string;
  chatName?: string | null;
  author: { name: string; isBot?: boolean };
  text: string;
  fileNames?: string[];
  imageRefs?: import('@cindy/im').TelegramHistoryImageRef[];
  sentAt: number;
}

export interface ChannelGroupContextArgs {
  botId: string;
  chatId: string;
  threadId: string;
  cursorScope?: string;
  triggerMessageId: string;
  replyMessageId?: string;
  reservedChars?: number;
  reservedMessages?: number;
  historyMediaToolsAvailable?: boolean;
}

/** 本地群窗口最近消息的只读投影(供 cindy_im read_messages 使用)。 */
export interface ChannelGroupRecentMessage {
  messageId: string;
  author: string;
  isBot: boolean;
  text: string;
  fileNames: string[];
  sentAt: number;
  threadId: string;
}

export interface ChannelGroupWindow {
  readonly providerPrefix: string;
  providerOf(botId: string): string;
  record(entry: ChannelGroupWindowEntry): Promise<void>;
  buildContextPrefix(args: ChannelGroupContextArgs): Promise<GroupContextAssembly>;
  resetCursors(options?: { clearPersisted?: boolean }): Promise<void>;
  listKnownGroups(botId: string): Promise<Array<{ chatId: string; chatName: string | null }>>;
  /** 读取某群(可选 topic)本地缓存的最近 N 条消息, 按时间升序返回。 */
  readRecentMessages(args: {
    botId: string;
    chatId: string;
    threadId?: string | null;
    limit?: number;
  }): Promise<ChannelGroupRecentMessage[]>;
}

const neutralizeFenceTags = createFenceNeutralizer(['group_chat_context', 'reply_context']);

export function createChannelGroupWindow(options: {
  providerPrefix: string;
  retention: GroupWindowRetentionPolicy;
  log: Logger;
}): ChannelGroupWindow {
  const { providerPrefix, retention, log } = options;
  const providerOf = (botId: string): string =>
    botId ? `${providerPrefix}:${botId}` : providerPrefix;
  const contextCursors = new Map<string, number>();

  return {
    providerPrefix,
    providerOf,
    async record(entry) {
      await recordGroupWindowEntry(
        {
          provider: providerOf(entry.botId),
          chatId: entry.chatId,
          threadId: entry.threadId,
          messageId: entry.messageId,
          chatName: entry.chatName,
          author: entry.author,
          text: entry.text,
          fileNames: entry.fileNames,
          imageRefs: entry.imageRefs,
          sentAt: entry.sentAt,
        },
        retention,
      );
    },
    buildContextPrefix(args) {
      const cursorKey = `${args.botId}:${args.chatId}:${args.cursorScope ?? args.threadId}`;
      return assembleGroupWindowContext({
        provider: providerOf(args.botId),
        chatId: args.chatId,
        threadId: args.threadId,
        cursors: contextCursors,
        cursorKey,
        triggerMessageId: args.triggerMessageId,
        replyMessageId: args.replyMessageId,
        reservedChars: args.reservedChars,
        reservedMessages: args.reservedMessages,
        historyMediaToolsAvailable: args.historyMediaToolsAvailable,
        neutralize: neutralizeFenceTags,
        log,
      });
    },
    resetCursors(resetOptions) {
      return resetGroupWindowCursors({
        cursors: contextCursors,
        providerPrefixes: [`${providerPrefix}:`],
        providerNames: [providerPrefix],
        ...(resetOptions?.clearPersisted === false ? { clearPersisted: false } : {}),
      });
    },
    async listKnownGroups(botId) {
      if (!botId) return [];
      const db = getDbClient().drizzle;
      const rows = await db
        .select({
          chatId: hookGroupMessages.chatId,
          chatName: sql<string | null>`max(${hookGroupMessages.chatName})`,
        })
        .from(hookGroupMessages)
        .where(eq(hookGroupMessages.provider, providerOf(botId)))
        .groupBy(hookGroupMessages.chatId)
        .orderBy(sql`max(${hookGroupMessages.sentAt}) desc`)
        .limit(50);
      return rows.map((r) => ({ chatId: r.chatId, chatName: r.chatName }));
    },
    async readRecentMessages(args) {
      if (!args.botId || !args.chatId) return [];
      const limit = Math.min(50, Math.max(1, Math.floor(args.limit ?? 20)));
      const db = getDbClient().drizzle;
      const filters = [
        eq(hookGroupMessages.provider, providerOf(args.botId)),
        eq(hookGroupMessages.chatId, args.chatId),
      ];
      if (args.threadId && args.threadId.trim().length > 0) {
        filters.push(eq(hookGroupMessages.threadId, args.threadId.trim()));
      }
      const rows = await db
        .select({
          messageId: hookGroupMessages.messageId,
          author: hookGroupMessages.author,
          isBot: hookGroupMessages.isBot,
          text: hookGroupMessages.text,
          fileNames: hookGroupMessages.fileNames,
          sentAt: hookGroupMessages.sentAt,
          threadId: hookGroupMessages.threadId,
        })
        .from(hookGroupMessages)
        .where(and(...filters))
        .orderBy(desc(hookGroupMessages.sentAt), desc(hookGroupMessages.id))
        .limit(limit);
      return rows.reverse().map((row) => {
        let parsedFiles: string[] = [];
        if (row.fileNames) {
          try {
            const raw = JSON.parse(row.fileNames) as unknown;
            if (Array.isArray(raw)) {
              parsedFiles = raw.filter((item): item is string => typeof item === 'string');
            }
          } catch {
            // ignore malformed JSON
          }
        }
        return {
          messageId: row.messageId,
          author: row.author,
          isBot: row.isBot === 1,
          text: row.text,
          fileNames: parsedFiles,
          sentAt: row.sentAt,
          threadId: row.threadId,
        };
      });
    },
  };
}

export const WECOM_PERSONAL_GROUP_WINDOW = createChannelGroupWindow({
  providerPrefix: 'wecom-personal',
  retention: { ...DEFAULT_GROUP_WINDOW_RETENTION },
  log: createLogger('wecom-group-window'),
});

export const DINGTALK_PERSONAL_GROUP_WINDOW = createChannelGroupWindow({
  providerPrefix: 'dingtalk-personal',
  retention: { ...DEFAULT_GROUP_WINDOW_RETENTION },
  log: createLogger('dingtalk-group-window'),
});

export const IMESSAGE_GROUP_WINDOW = createChannelGroupWindow({
  providerPrefix: 'imessage-local', retention: { ...DEFAULT_GROUP_WINDOW_RETENTION },
  log: createLogger('imessage-group-window'),
});

export async function resetChannelGroupContextCursors(options?: {
  clearPersisted?: boolean;
}): Promise<void> {
  await Promise.all([
    WECOM_PERSONAL_GROUP_WINDOW.resetCursors(options),
    DINGTALK_PERSONAL_GROUP_WINDOW.resetCursors(options),
    IMESSAGE_GROUP_WINDOW.resetCursors(options),
  ]);
}

export function sanitizeGroupWindowName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .slice(0, 64);
}
