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

/** 一条入窗消息(入站或 bot 自己的出站)。botId = 这条连接的 botContextId。 */
export interface ChannelGroupWindowEntry {
  botId: string;
  chatId: string;
  /** 话题 id; '' = 主群流。 */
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
  /** 窗口维度(话题 id 或 '' 主群流)。 */
  threadId: string;
  /**
   * 游标命名空间(缺省 = threadId)。只能传稳定、低基数的 lane scope; 不得传
   * messageId/requestId/turnId 等逐消息高基数值, 否则会制造无界游标行。
   */
  cursorScope?: string;
  /** 触发消息的渠道原生 message id —— 从上下文中精确剔除「当前消息」。 */
  triggerMessageId: string;
  replyMessageId?: string;
  reservedChars?: number;
  reservedMessages?: number;
  /** Host runtimes do not expose the desktop-only group history MCP. */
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
  /** provider 列值的渠道前缀(不含冒号)。 */
  readonly providerPrefix: string;
  /** 该 bot 的 provider 命名空间。 */
  providerOf(botId: string): string;
  /** 入窗(幂等: 同 (provider,chat,thread,message) 唯一键重复插入直接忽略)。 */
  record(entry: ChannelGroupWindowEntry): Promise<void>;
  /**
   * 为一次群 lane 触发组装本地群上下文前缀。窗口为空返回空前缀(commit 仍可能
   * 推进游标 —— 窗口里只剩触发消息自己时也要前移)。
   */
  buildContextPrefix(args: ChannelGroupContextArgs): Promise<GroupContextAssembly>;
  /** 清理本渠道 provider 的内存游标(默认连持久游标一起清)。 */
  resetCursors(options?: { clearPersisted?: boolean }): Promise<void>;
  /** 该 bot 见过的群(窗口表 distinct chat), 按最近活跃排序。 */
  listKnownGroups(botId: string): Promise<Array<{ chatId: string; chatName: string | null }>>;
  /** 读取某群(可选 topic)本地缓存的最近 N 条消息, 按时间升序返回。 */
  readRecentMessages(args: {
    botId: string;
    chatId: string;
    threadId?: string | null;
    limit?: number;
  }): Promise<ChannelGroupRecentMessage[]>;
  /** 本地窗口是否记录过该消息是当前 bot 自己发出的(用于撤回归属核验)。 */
  isKnownBotMessage(args: {
    botId: string;
    chatId: string;
    messageId: string;
  }): Promise<boolean>;
}

/** 中和正文/署名里出现的栅栏标签, 消息内容不能自行闭合上下文边界。 */
const neutralizeFenceTags = createFenceNeutralizer(['group_chat_context', 'reply_context']);

export function createChannelGroupWindow(options: {
  providerPrefix: string;
  /**
   * 该渠道生效的容量安全阀。按引用读取 —— 测试可以就地改小阈值把回收逼出来。
   * 额度按 provider 命名空间独立计算, 不跨 bot、不跨渠道。
   */
  retention: GroupWindowRetentionPolicy;
  log: Logger;
}): ChannelGroupWindow {
  const { providerPrefix, retention, log } = options;
  const providerOf = (botId: string): string =>
    botId ? `${providerPrefix}:${botId}` : providerPrefix;
  /**
   * 每 lane 的增量游标(上次拼装到的窗口行 id)。内存态只作热缓存, 持久事实在
   * hook_group_context_cursors; 重启后首次触发从本地 DB 恢复增量语义。
   */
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
    async isKnownBotMessage(args) {
      if (!args.botId || !args.chatId || !args.messageId) return false;
      const db = getDbClient().drizzle;
      const rows = await db
        .select({ id: hookGroupMessages.id })
        .from(hookGroupMessages)
        .where(
          and(
            eq(hookGroupMessages.provider, providerOf(args.botId)),
            eq(hookGroupMessages.chatId, args.chatId),
            eq(hookGroupMessages.messageId, args.messageId),
            eq(hookGroupMessages.isBot, 1),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

/**
 * 企业微信 / 钉钉的个人 bot(设置页那份与伙伴自有连接)共用这两个实例。
 *
 * 两个平台的机器人在群里只收到 @ 它的消息(企业微信传输层还只放行用户), 所以窗口里是
 * 群里每次 @ 机器人的消息加机器人自己的回复 —— 跨 `/new` 保留, 也给钉钉群里被 `!stop`
 * 丢掉的排队消息留个底。存储边界与 Telegram 相同: 没有日常清理, 只有按 provider 的
 * 容量安全阀。
 */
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

/** 登出 / 换账号 / 删除账号数据时与 Telegram 同口径清理企业微信与钉钉的游标。 */
export async function resetChannelGroupContextCursors(options?: {
  clearPersisted?: boolean;
}): Promise<void> {
  await Promise.all([
    WECOM_PERSONAL_GROUP_WINDOW.resetCursors(options),
    DINGTALK_PERSONAL_GROUP_WINDOW.resetCursors(options),
    IMESSAGE_GROUP_WINDOW.resetCursors(options),
  ]);
}

/** 渠道显示名(发言人/群名)消毒: 平台可改字段是不可信输入, 去控制字符与换行。 */
export function sanitizeGroupWindowName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .slice(0, 64);
}
