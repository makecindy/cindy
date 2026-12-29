import { useMemo } from 'react';
import { unreadSnapshot, useHiddenMarks, useLocalUnreadSource } from '@/components/sidebar/localUnread';
import type { BotGroupSummary, BotGroupThreadUnread } from '../../../shared/botGroupChat';
import type { BotProfile } from './botStore';
import { isOpenableBotTopic } from './botTopicUnread';
import { botGroupReadKey, botGroupUnreadCount, getBotLastReadAt } from './botReadState';
import { isRemoteBotUnread, remoteBotKey, type RemoteBot } from './remoteBotRoster';

type Hidden = ReadonlyMap<string, unknown>;
type Items = Map<string, string | null>;
const empty: Hidden = new Map();
const groupKey = (group: string, root: string, id: string) => JSON.stringify(['group', group, root, id]);
const valid = (id: string) => typeof id === 'string' && !!id.trim();

export function remainingMessages(
  source: 'bot' | 'topic', session: string, count: number, ids: readonly string[] | undefined,
  hidden: Hidden, items?: Items,
) {
  if (!count) return 0;
  if (!session || !Array.isArray(ids) || ids.length !== count || !ids.every(valid) || new Set(ids).size !== count) {
    items?.set(JSON.stringify([source, session]), null);
    return count;
  }
  let visible = 0;
  for (const id of ids) {
    const key = JSON.stringify([source, session, id]);
    items?.set(key, id);
    if (!hidden.has(key)) visible++;
  }
  return visible;
}

export function groupMarks(group: BotGroupSummary, hidden: Hidden, items?: Items) {
  const count = botGroupUnreadCount(group);
  const mentioned = group.serverUnread?.mentioned === true;
  let events = group.serverUnread ? group.unreadEvents : undefined;
  if (!group.serverUnread && group.incomingMessageIds && group.incomingMessageTimes) {
    const read = getBotLastReadAt(botGroupReadKey(group.id));
    const times = group.incomingMessageTimes;
    if (read !== null && times.length === group.incomingMessageIds.length && times.length < 99) {
      events = group.incomingMessageIds.flatMap((id, index) => Date.parse(times[index]) > read
        ? [{ id, root: '', listed: true, mentioned: false }] : []);
    }
  }
  const listed = events?.filter(event => event.listed);
  if (!group.id || !events || listed?.length !== count || listed.some(event => event.mentioned) !== mentioned
    || events.some(event => !valid(event.id) || typeof event.root !== 'string')
    || new Set(events.map(event => event.id)).size !== events.length) {
    if (count) items?.set(JSON.stringify(['group', group.id]), null);
    return { count, mentioned };
  }
  for (const event of events) items?.set(groupKey(group.id, event.root, event.id), event.id);
  const visible = listed.filter(event => !hidden.has(groupKey(group.id, event.root, event.id)));
  return { count: visible.length, mentioned: visible.some(event => event.mentioned) };
}

export function useThreadMarks(group: string | undefined, root: string, unread?: BotGroupThreadUnread) {
  const items: Items = new Map();
  const count = unread?.count ?? 0;
  const events = unread?.events;
  const scope = JSON.stringify(['thread', group, root]);
  const complete = !!group && !!root && !!events && events.length === count
    && events.every(event => valid(event.id)) && new Set(events.map(event => event.id)).size === count;
  if (complete) {
    for (const event of events) items.set(groupKey(group, root, event.id), event.id);
  } else if (count) items.set(scope, null);
  const hidden = useLocalUnreadSource(items, scope, unreadSnapshot(unread ?? items), complete || count === 0);
  if (!complete) return { count, mentioned: !!unread?.mentioned };
  const visible = events.filter(event => !hidden.has(groupKey(group, root, event.id)));
  return { count: visible.length, mentioned: visible.some(event => event.mentioned) };
}

export function useTeammateMarks(
  bots: readonly BotProfile[], main: Readonly<Record<string, number>>,
  groups: readonly BotGroupSummary[], remote: readonly RemoteBot[], revision: string, source: object = bots,
) {
  const hidden = useHiddenMarks();
  const { counts, messages, chats, unavailable } = useMemo(() => {
    const counts = { ...main };
    const messages: Items = new Map();
    const chats: Items = new Map();
    const unavailable: Items = new Map();
    for (const bot of bots) {
      if (bot.hiddenAt || bot.status === 'archived' || bot.status === 'deleting') continue;
      counts[bot.id] = remainingMessages('bot', bot.canonicalSessionId ?? '', main[bot.id] ?? 0,
        bot.unreadMessageIds, hidden, messages);
      for (const topic of bot.sessions) {
        if (isOpenableBotTopic(topic)) counts[bot.id] += remainingMessages('topic', topic.id,
          topic.unreadCount ?? 0, topic.unreadMessageIds, hidden, messages);
      }
    }
    for (const group of groups) if (!group.archived) groupMarks(group, empty, chats);
    for (const bot of remote) if (isRemoteBotUnread(bot)) unavailable.set('remote:' + remoteBotKey(bot), null);
    return { counts, messages, chats, unavailable };
  }, [bots, main, groups, remote, revision, hidden]);
  useLocalUnreadSource(messages, 'partners', unreadSnapshot(source));
  useLocalUnreadSource(chats, 'groups', unreadSnapshot(groups));
  useLocalUnreadSource(unavailable, 'remote', unreadSnapshot(remote));
  return { unread: counts, groupUnread: (group: BotGroupSummary) => groupMarks(group, hidden) };
}
