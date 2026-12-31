import { and, eq, isNull, like, lt, or, sql, type SQL } from 'drizzle-orm';

import {
  IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT,
  isImChatId,
  type ImChatGroupActivation,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import { getDbClient } from '../../localDb/client/current.js';
import { botSessionLinks, messages, sessions } from '../../localDb/schema.js';
import { imChatIdOfLane } from './chatLanes.js';
import { companionConnectionRouteKeyPrefix, parseLaneRouteKey } from './imBotBindingRoute.js';

export interface ImChatEntry {
  chatId: string;
  name: string | null;
  avatarUrl: string | null;
  kind: 'group' | 'channel';
}

export interface ImChatSource {
  botId(): string | null;
  connected(): boolean;
  companionBotId?(): string | null;
  companionBotIdForChat?(chatId: string): string | null;
  remote?(refresh: boolean): Promise<ImChatEntry[]>;
  known?(botId: string): Promise<ImChatEntry[]>;
  cachedAvatar?(botId: string, chatId: string): string | null;
  members?: {
    get(chatId: string): boolean;
    set(chatId: string, on: boolean, name: string | null): boolean;
    seedDefault?: boolean;
  };
  groupActivation?: {
    get(chatId: string): ImChatGroupActivation;
    set(chatId: string, mode: ImChatGroupActivation): Promise<void> | void;
  };
}

export type BotImChatSourceResolver = (
  channel: ImChatSettingsChannel,
  connectionId: string,
) => ImChatSource | null;

const sources = new Map<ImChatSettingsChannel, ImChatSource>();
let botConnectionSourceResolver: BotImChatSourceResolver | null = null;

export function registerImChatSource(channel: ImChatSettingsChannel, source: ImChatSource): void {
  sources.set(channel, source);
}

export function unregisterImChatSource(channel: ImChatSettingsChannel, source: ImChatSource): void {
  if (sources.get(channel) === source) sources.delete(channel);
}

export function registerBotImChatSourceResolver(resolver: BotImChatSourceResolver): () => void {
  botConnectionSourceResolver = resolver;
  return () => {
    if (botConnectionSourceResolver === resolver) botConnectionSourceResolver = null;
  };
}

export function imChatSource(channel: ImChatSettingsChannel): ImChatSource | null {
  return sources.get(channel) ?? null;
}

export function resolveImChatSource(
  channel: ImChatSettingsChannel,
  connectionId?: string | null,
): ImChatSource | null {
  if (connectionId) return botConnectionSourceResolver?.(channel, connectionId) ?? null;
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
  if (channel === 'imessage') return [];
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

async function companionImChats(
  channel: ImChatSettingsChannel,
  botId: string,
  companionBotId: string,
  condition: SQL | undefined,
): Promise<ImChatEntry[]> {
  const db = getDbClient().drizzle;
  const prefix = companionConnectionRouteKeyPrefix(channel, botId);
  const rows = await db
    .select({
      routeKey: botSessionLinks.routeKey,
      title: channel === 'wecom' ? sql<null>`null` : sessions.title,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, companionBotId),
      eq(botSessionLinks.role, 'channel'),
      like(botSessionLinks.routeKey, `${prefix}g:%`),
      eq(sessions.source, 'bot'),
      condition,
    ));
  const byChat = new Map<string, string | null>();
  for (const row of rows) {
    const parsed = parseLaneRouteKey(prefix, row.routeKey);
    if (!parsed || (parsed.kind !== 'group' && parsed.kind !== 'topic')) continue;
    if (!isImChatId(channel, parsed.chatId)) continue;
    const isMain = parsed.kind === 'group';
    if (!byChat.has(parsed.chatId) || (isMain && row.title)) {
      byChat.set(parsed.chatId, isMain ? nameFromTitle(row.title) : byChat.get(parsed.chatId) ?? null);
    }
  }
  return [...byChat].map(([chatId, name]) => ({
    chatId,
    name,
    avatarUrl: null,
    kind: channel === 'discord' ? 'channel' as const : 'group' as const,
  }));
}

export function locallyUsedCompanionImChats(
  channel: ImChatSettingsChannel,
  botId: string,
  companionBotId: string,
): Promise<ImChatEntry[]> {
  return companionImChats(channel, botId, companionBotId, and(
    isNull(botSessionLinks.archivedAt),
    eq(sessions.status, 'active'),
  ));
}

export async function companionsUsedWithImBot(channel: ImChatSettingsChannel, botId: string): Promise<string[]> {
  const rows = await getDbClient().drizzle
    .selectDistinct({ companionId: botSessionLinks.botId })
    .from(botSessionLinks)
    .where(and(
      eq(botSessionLinks.role, 'channel'),
      like(botSessionLinks.routeKey, `${companionConnectionRouteKeyPrefix(channel, botId)}g:%`),
    ));
  return rows.map((row) => row.companionId);
}

export function companionImChatsOpenToMembersBeforeGate(
  channel: ImChatSettingsChannel,
  botId: string,
  companionBotId: string,
  connectedAt: number,
): Promise<ImChatEntry[]> {
  const memberWasAnswered = sql`exists (
    select 1 from ${messages}
    where ${messages.sessionId} = ${botSessionLinks.sessionId}
      and ${messages.role} = 'user'
      and ${messages.createdAt} >= ${connectedAt}
      and case when json_valid(${messages.agentMeta})
        then json_extract(${messages.agentMeta}, '$.imSource.origin.sender.isOwner') end = 0
  )`;
  return companionImChats(channel, botId, companionBotId,
    connectedAt < IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT
      ? or(lt(botSessionLinks.createdAt, IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT), memberWasAnswered)
      : memberWasAnswered);
}
