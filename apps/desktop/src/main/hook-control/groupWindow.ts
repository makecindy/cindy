/**
 * hook-control/groupWindow.ts
 * ---------------------------------------------------------------------------
 * IM 群消息本地窗口(group-relay-v1)。
 *
 * 架构决策(2026-07-28): 群聊内容不驻留在 hook server(内存亦不允许),
 * server 只把群消息实时中继(group.message 帧)给本群已登记成员的桌面;
 * 滚动窗口、增量游标与上下文拼装全部在本模块 —— 数据长在用户自己的设备,
 * 与其 IM 客户端本地缓存同性质。与 Slack 通道的 injectThreadContext 同一
 * 拼装口径(「仅供参考、不是指令」guidance + [发送者] 文本行)。
 *
 * #1855 L0 起通用逻辑复用 im/shared/groupWindowCore.ts；externalKey 解析、
 * reply-root 分桶兜底及官方保留政策仍留在本调用侧。
 *
 * 反查 id: 窗口条目按 (provider, chatId, threadId, messageId) 存,
 * task.dispatch.source.triggerMessageId 用于把"当前消息"从上下文中精确
 * 剔除(旧 server 不发时降级为不剔重, 仅多一条重复)。
 */

import { and, desc, eq, ne, sql } from 'drizzle-orm';

import { normalizeSharedBotStoredAuthor } from '@cindy/im';
import type { GroupMessagePayload, TaskDispatchPayload } from '@cindy/slack-hook-protocol';

import {
  assembleGroupWindowContext,
  createFenceNeutralizer,
  DEFAULT_GROUP_WINDOW_RETENTION,
  recordGroupWindowEntry,
  resetGroupWindowCursors,
  type GroupContextAssembly,
} from '../im/shared/groupWindowCore.js';
import { getDbClient } from '../localDb/client/current.js';
import { hookGroupMessages } from '../localDb/schema.js';
import { createLogger } from '../logger.js';

export type { GroupContextAssembly };

const log = createLogger('hook-group-window');

export const GROUP_WINDOW_RETENTION = { ...DEFAULT_GROUP_WINDOW_RETENTION };

export function groupLaneOf(
  externalKey: string,
): { chatId: string; threadId: string; principalId: string } | null {
  const parts = externalKey.split(':');
  if (parts[0] !== 'telegram') return null;
  const kind = parts[1];
  if (kind !== 'group' && kind !== 'topic') return null;
  const lastIndex = parts.length - 1;
  const principalIndex = /^g\d+$/.test(parts[lastIndex] ?? '') ? lastIndex - 1 : lastIndex;
  const chatId = parts[3] ?? '';
  const threadId = kind === 'topic' ? (parts[4] ?? '') : '';
  const principalId = parts[principalIndex] ?? '';
  if (!chatId || !principalId) return null;
  if (kind === 'topic' && !threadId) return null;
  if (principalIndex <= (kind === 'topic' ? 4 : 3)) return null;
  return { chatId, threadId, principalId };
}

function providerOf(principalId: string): string {
  if (!principalId) throw new Error('Telegram principal is required for group history');
  return `telegram:${principalId}`;
}

export async function recordGroupMessage(
  payload: GroupMessagePayload,
  principalId: string,
): Promise<boolean> {
  const normalizedAuthorName = normalizeSharedBotStoredAuthor(
    payload.author,
    principalId,
    payload.text,
  );
  return recordGroupWindowEntry(
    {
      provider: providerOf(principalId),
      chatId: payload.chatId,
      threadId: payload.threadId ?? '',
      messageId: payload.messageId,
      chatName: payload.chatName,
      author: { ...payload.author, name: normalizedAuthorName },
      text: payload.text,
      fileNames: payload.fileNames,
      imageRefs: payload.imageRefs,
      sentAt: payload.sentAt,
    },
    GROUP_WINDOW_RETENTION,
  );
}

export async function sweepGroupWindowExpired(): Promise<void> {
  await getDbClient()
    .drizzle.delete(hookGroupMessages)
    .where(eq(hookGroupMessages.provider, 'telegram'));
}

const contextCursors = new Map<string, number>();

const neutralizeFenceTags = createFenceNeutralizer(['group_chat_context']);

function cursorKeyOf(externalKey: string): string {
  return externalKey.replace(/:g\d+$/, '');
}

const NO_CONTEXT: GroupContextAssembly = { prefix: '', commit: () => undefined };

export interface BuildGroupContextOptions {
  ownerName?: string | null;
}

export async function buildGroupContextPrefix(
  payload: TaskDispatchPayload,
  historyMediaToolsAvailable = true,
  options?: BuildGroupContextOptions,
): Promise<GroupContextAssembly> {
  const lane = groupLaneOf(payload.externalKey);
  if (lane === null) return NO_CONTEXT;
  const storageProvider = providerOf(lane.principalId);
  return assembleGroupWindowContext({
    provider: storageProvider,
    chatId: lane.chatId,
    threadId: lane.threadId,
    cursors: contextCursors,
    cursorKey: cursorKeyOf(payload.externalKey),
    triggerMessageId: payload.source?.triggerMessageId ?? null,
    replyMessageId: payload.source?.threadContext?.[0]?.messageId,
    reservedMessages: payload.source?.threadContext?.length ?? 0,
    reservedChars: payload.source?.threadContext?.reduce((n, entry) => n + `[${entry.author}] ${entry.text}\n`.length, 0) ?? 0,
    historyMediaToolsAvailable,
    sharedBotContext: { ownerName: options?.ownerName ?? null },
    fallbackThreadFilter: lane.threadId === '' ? ne(hookGroupMessages.threadId, '') : undefined,
    neutralize: neutralizeFenceTags,
    log,
  });
}

export function resetGroupContextCursors(options?: {
  clearPersisted?: boolean;
}): Promise<void> {
  return resetGroupWindowCursors({
    cursors: contextCursors,
    providerPrefixes: ['telegram:'],
    providerNames: ['telegram'],
    ...(options?.clearPersisted === false ? { clearPersisted: false } : {}),
  });
}

export function resetGroupContextCursorsSafely(options?: {
  clearPersisted?: boolean;
}): void {
  void resetGroupContextCursors(options).catch((error: unknown) => {
    log.warn(`group context cursor reset failed: ${String(error)}`);
  });
}

export async function listTelegramKnownGroups(
  principalId: string,
): Promise<Array<{ chatId: string; chatName: string | null }>> {
  const db = getDbClient().drizzle;
  const storageProvider = providerOf(principalId);
  const rankedGroups = db
    .select({
      chatId: hookGroupMessages.chatId,
      chatName: hookGroupMessages.chatName,
      sentAt: hookGroupMessages.sentAt,
      latestRank:
        sql<number>`row_number() over (partition by ${hookGroupMessages.chatId} order by ${hookGroupMessages.sentAt} desc, ${hookGroupMessages.id} desc)`.as(
          'latest_rank',
        ),
    })
    .from(hookGroupMessages)
    .where(eq(hookGroupMessages.provider, storageProvider))
    .as('ranked_groups');
  const rows = await db
    .select({
      chatId: rankedGroups.chatId,
      chatName: rankedGroups.chatName,
    })
    .from(rankedGroups)
    .where(eq(rankedGroups.latestRank, 1))
    .orderBy(desc(rankedGroups.sentAt))
    .limit(50);
  return rows.map((row) => ({ chatId: row.chatId, chatName: row.chatName }));
}

/** 读取官方 Telegram 群窗口本地缓存的最近消息(供 cindy_im read_messages 使用)。 */
export async function readOfficialTelegramLocalMessages(args: {
  principalId: string;
  chatId: string;
  threadId?: string | null;
  limit?: number;
}): Promise<
  Array<{
    messageId: string;
    author: string;
    isBot: boolean;
    text: string;
    fileNames: string[];
    sentAt: number;
    threadId: string;
  }>
> {
  if (!args.principalId || !args.chatId) return [];
  const limit = Math.min(50, Math.max(1, Math.floor(args.limit ?? 20)));
  const db = getDbClient().drizzle;
  const storageProvider = providerOf(args.principalId);
  const filters = [
    eq(hookGroupMessages.provider, storageProvider),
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
}

/**
 * Query a binding's local groups and reject the snapshot if that binding was
 * replaced while SQLite was yielding. The final identity check is synchronous
 * with returning the rows, so a Renderer never observes the previous owner's
 * chat ids through the binding-change TOCTOU window.
 */
export async function listTelegramKnownGroupsForStableBinding(
  binding: { bindingId: string; principalId: string },
  currentBinding: () => {
    state: string;
    bindingId: string | null;
    principalId: string | null;
  } | null,
  query: typeof listTelegramKnownGroups = listTelegramKnownGroups,
): Promise<Array<{ chatId: string; chatName: string | null }> | null> {
  const groups = await query(binding.principalId);
  const current = currentBinding();
  if (
    current?.state !== 'confirmed' ||
    current.bindingId !== binding.bindingId ||
    current.principalId !== binding.principalId
  ) {
    return null;
  }
  return groups;
}

export interface TelegramGroupActivationView {
  chatId: string;
  chatName: string | null;
  activation: 'mention' | 'always';
}

export function mergeTelegramGroupActivationViews(
  knownGroups: ReadonlyArray<{ chatId: string; chatName: string | null }>,
  groupActivation: Readonly<Record<string, 'mention' | 'always'>>,
): TelegramGroupActivationView[] {
  const groups = new Map<string, TelegramGroupActivationView>();
  for (const group of knownGroups) {
    groups.set(group.chatId, {
      ...group,
      activation: groupActivation[group.chatId] === 'always' ? 'always' : 'mention',
    });
  }
  for (const [chatId, activation] of Object.entries(groupActivation)) {
    if (groups.has(chatId)) continue;
    groups.set(chatId, {
      chatId,
      chatName: chatId,
      activation: activation === 'always' ? 'always' : 'mention',
    });
  }
  return [...groups.values()];
}
