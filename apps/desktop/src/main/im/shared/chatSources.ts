import { and, eq, like, sql } from 'drizzle-orm';

import type { ImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { getDbClient } from '../../localDb/client/current.js';
import { sessions } from '../../localDb/schema.js';
import { imChatIdOfLane } from './chatLanes.js';

export interface ImChatEntry {
  chatId: string;
  name: string | null;
  avatarUrl: string | null;
  kind: 'group' | 'channel';
}

export interface ImChatSource {
  botId(): string | null;
  connected(): boolean;
  generatedReplyBinding?(create?: boolean): ((chatId: string) => string) | null;
  remote?(refresh: boolean): Promise<ImChatEntry[]>;
  known?(botId: string): Promise<ImChatEntry[]>;
  cachedAvatar?(botId: string, chatId: string): string | null;
  members?: {
    get(chatId: string): boolean;
    set(chatId: string, on: boolean, name: string | null): boolean;
  };
}

const sources = new Map<ImChatSettingsChannel, ImChatSource>();

export function registerImChatSource(channel: ImChatSettingsChannel, source: ImChatSource): void {
  sources.set(channel, source);
}

export function unregisterImChatSource(channel: ImChatSettingsChannel, source: ImChatSource): void {
  if (sources.get(channel) === source) sources.delete(channel);
}

export function imChatSource(channel: ImChatSettingsChannel): ImChatSource | null {
  return sources.get(channel) ?? null;
}

export function imChatEntriesOfWindow(rows: ReadonlyArray<{ chatId: string; chatName: string | null }>): ImChatEntry[] {
  return rows.map((row) => ({ chatId: row.chatId, name: row.chatName?.trim() || null, avatarUrl: null, kind: 'group' }));
}

function nameFromTitle(title: string | null): string | null {
  const name = title?.replace(/^\[[^\]]*\]\s*/, '').replace(/^.{1,8}?群聊\s*·\s*/, '').trim();
  return name || null;
}

export async function locallyUsedImChats(channel: ImChatSettingsChannel, botId: string): Promise<ImChatEntry[]> {
  const db = getDbClient().drizzle;
  const rows = channel === 'feishu'
    ? await db.select({ lane: sessions.feishuOpenId, title: sessions.title }).from(sessions)
      .where(and(eq(sessions.source, 'feishu'), eq(sessions.feishuBotAppId, botId), like(sessions.feishuOpenId, 'g/%')))
    : await db.select({ lane: sessions.imUserId, title: channel === 'wecom' ? sql<null>`null` : sessions.title }).from(sessions)
      .where(and(eq(sessions.source, channel), eq(sessions.imBotContextId, botId),
        like(sessions.imUserId, channel === 'wecom' ? 'group/%' : 'g/%')));
  const byChat = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.lane) continue;
    const chatId = imChatIdOfLane(channel, row.lane);
    if (!chatId) continue;
    const isMain = row.lane.split('/').length <= (channel === 'discord' ? 3 : 2);
    if (!byChat.has(chatId) || (isMain && row.title)) byChat.set(chatId, isMain ? nameFromTitle(row.title) : byChat.get(chatId) ?? null);
  }
  return [...byChat].map(([chatId, name]) => ({
    chatId,
    name,
    avatarUrl: null,
    kind: channel === 'discord' ? 'channel' as const : 'group' as const,
  }));
}
