import type { BotProfile, BotSessionProjection } from './botStore';

type TopicBot = Pick<BotProfile, 'sessions'>;

export function isOpenableBotTopic(session: BotSessionProjection): boolean {
  return session.role === 'thread' && session.unreadCount !== undefined && !window.electronAPI?.hostClientMode;
}

export function botTopicUnreadCount(bot: TopicBot): number {
  return bot.sessions.filter(isOpenableBotTopic).reduce((sum, topic) => sum + (topic.unreadCount ?? 0), 0);
}

export function withTopicUnreadCounts(
  bots: readonly Pick<BotProfile, 'id' | 'sessions'>[],
  mainUnread: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  const combined: Record<string, number> = { ...mainUnread };
  for (const bot of bots) {
    const topics = botTopicUnreadCount(bot);
    if (topics > 0) combined[bot.id] = (combined[bot.id] ?? 0) + topics;
  }
  return combined;
}

export function withLatestTopicMessage<T extends TopicBot & Pick<BotProfile, 'lastMessageAt' | 'lastMessagePreview'>>(bot: T): T {
  let latest: BotSessionProjection | undefined;
  for (const topic of bot.sessions.filter(isOpenableBotTopic)) {
    if ((topic.lastMessageAt ?? 0) > (latest?.lastMessageAt ?? bot.lastMessageAt ?? 0)) latest = topic;
  }
  return latest ? { ...bot, lastMessageAt: latest.lastMessageAt, lastMessagePreview: latest.lastMessagePreview } : bot;
}
