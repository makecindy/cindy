import { eq, sql } from 'drizzle-orm';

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

export interface ChannelGroupWindow {
  readonly providerPrefix: string;
  providerOf(botId: string): string;
  record(entry: ChannelGroupWindowEntry): Promise<void>;
  buildContextPrefix(args: ChannelGroupContextArgs): Promise<GroupContextAssembly>;
  resetCursors(options?: { clearPersisted?: boolean }): Promise<void>;
  listKnownGroups(botId: string): Promise<Array<{ chatId: string; chatName: string | null }>>;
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
