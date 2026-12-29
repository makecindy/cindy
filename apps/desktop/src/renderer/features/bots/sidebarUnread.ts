import { useMemo } from 'react';
import { useLocalUnreadSource } from '@/components/sidebar/localUnread';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import type { BotProfile } from './botStore';
import { isOpenableBotTopic } from './botTopicUnread';
import { botGroupUnreadCount } from './botReadState';
import { isRemoteBotUnread, remoteBotKey, type RemoteBot } from './remoteBotRoster';

export function teammateMarks(
  bots: readonly BotProfile[], main: Readonly<Record<string, number>>,
  groups: readonly BotGroupSummary[], remote: readonly RemoteBot[],
) {
  const items = new Map<string, string | null>();
  for (const bot of bots) {
    if (bot.hiddenAt || bot.status === 'archived' || bot.status === 'deleting') continue;
    if (main[bot.id] > 0) {
      items.set('bot:' + bot.id, bot.id && bot.lastMessageAt && bot.canonicalSessionId
        ? JSON.stringify([bot.canonicalSessionId, bot.lastMessageAt, main[bot.id]]) : null);
    }
    for (const topic of bot.sessions) {
      if (!isOpenableBotTopic(topic) || !topic.unreadCount) continue;
      items.set('topic:' + topic.id, topic.id && topic.lastMessageAt
        ? JSON.stringify([topic.lastMessageAt, topic.unreadCount]) : null);
    }
  }
  for (const group of groups) {
    if (group.archived) continue;
    const count = botGroupUnreadCount(group);
    if (!count) continue;
    const last = group.lastMessage;
    const localTimes = !group.serverUnread && group.lastReplyAt && group.incomingMessageTimes?.length
      ? group.incomingMessageTimes : undefined;
    const version = last?.messageId && !last.isSelf && !last.threadRootId ? last.messageId : localTimes;
    items.set('group:' + group.id, group.id && version
      ? JSON.stringify([version, last?.createdAt, group.lastReplyAt, count, group.serverUnread?.mentioned])
      : null);
  }
  for (const bot of remote) {
    if (isRemoteBotUnread(bot)) items.set('remote:' + remoteBotKey(bot), null);
  }
  return items;
}

export function useTeammateMarks(
  bots: readonly BotProfile[], main: Readonly<Record<string, number>>,
  groups: readonly BotGroupSummary[], remote: readonly RemoteBot[], revision: string,
) {
  const items = useMemo(() => teammateMarks(bots, main, groups, remote), [bots, main, groups, remote, revision]);
  const hidden = useLocalUnreadSource(items);
  const unread = useMemo(() => {
    const counts = { ...main };
    for (const bot of bots) {
      if (hidden.has('bot:' + bot.id)) counts[bot.id] = 0;
      for (const topic of bot.sessions) {
        if (isOpenableBotTopic(topic) && !hidden.has('topic:' + topic.id)) {
          counts[bot.id] = (counts[bot.id] ?? 0) + (topic.unreadCount ?? 0);
        }
      }
    }
    return counts;
  }, [main, bots, hidden]);
  return { unread, isGroupUnread: (group: BotGroupSummary) =>
    !hidden.has('group:' + group.id) && botGroupUnreadCount(group) > 0 };
}
