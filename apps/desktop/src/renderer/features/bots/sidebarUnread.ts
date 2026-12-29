import { useMemo } from 'react';
import { type ReadEvidence, unreadSnapshot, useHiddenMarks, useLocalUnreadSource } from '@/components/sidebar/localUnread';
import type { BotGroupSummary, BotGroupThreadUnread } from '../../../shared/botGroupChat';
import type { BotProfile } from './botStore';
import { isOpenableBotTopic } from './botTopicUnread';
import { botDmThreadReadKey, botGroupReadKey, botGroupUnreadCount, getBotLastReadAt } from './botReadState';
import { isRemoteBotUnread, remoteBotKey, type RemoteBot } from './remoteBotRoster';

type Hidden = ReadonlyMap<string, unknown>;
type Items = Map<string, string | null>;
const empty: Hidden = new Map();
const groupKey = (group: string, root: string, id: string) => JSON.stringify(['group', group, root, id]);
const groupScope = (group: string, root: string) => JSON.stringify(['group', group, root]);
const validSeq = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);
const valid = (id: string) => typeof id === 'string' && !!id.trim();

export function remainingMessages(
  source: 'bot' | 'topic', session: string, count: number, ids: readonly string[] | undefined,
  hidden: Hidden, items?: Items, fallbackId?: string,
) {
  if (!count) return 0;
  if (!session || !Array.isArray(ids) || ids.length !== count || !ids.every(valid) || new Set(ids).size !== count) {
    items?.set(JSON.stringify([source, session || null, session ? null : fallbackId]), null);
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
  let events = group.serverUnread && !group.unreadEventsTruncated ? group.unreadEvents : undefined;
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
    if (count || group.unreadEventsTruncated || events?.length) items?.set(JSON.stringify(['group', group.id]), null);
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
  const scope = groupScope(group ?? '', root);
  const evidence: ReadEvidence = { positions: new Map(), watermarks: new Map() };
  if (group && root && validSeq(unread?.readSequence)) {
    evidence.watermarks.set(scope, BigInt(unread.readSequence));
  }
  const complete = !!group && !!root && !!events && events.length === count
    && events.every(event => valid(event.id)) && new Set(events.map(event => event.id)).size === count;
  if (complete) {
    for (const event of events) {
      const key = groupKey(group, root, event.id);
      if (validSeq(event.seq) && BigInt(event.seq) > 0n) {
        items.set(key, event.id);
        evidence.positions.set(key, { scope, through: BigInt(event.seq) });
      } else items.set(key, null);
    }
  } else if (count) items.set(scope, null);
  const hidden = useLocalUnreadSource(items, scope, unreadSnapshot(unread ?? items), evidence);
  if (!complete) return { count, mentioned: !!unread?.mentioned };
  const visible = events.filter(event => !validSeq(event.seq) || BigInt(event.seq) === 0n ||
    !hidden.has(groupKey(group, root, event.id)));
  return { count: visible.length, mentioned: visible.some(event => event.mentioned) };
}

export function useTeammateMarks(
  bots: readonly BotProfile[], main: Readonly<Record<string, number>>,
  groups: readonly BotGroupSummary[], remote: readonly RemoteBot[], revision: string, source: object = bots,
) {
  const hidden = useHiddenMarks();
  const { counts, messages, chats, unavailable, evidence, groupEvidence } = useMemo(() => {
    const counts = { ...main };
    const evidence: ReadEvidence = { positions: new Map(), watermarks: new Map() };
    const groupEvidence: ReadEvidence = { positions: new Map(), watermarks: new Map() };
    function record(evidence: ReadEvidence, scope: string, read: number | null, times?: number[], keys?: string[]) {
      if (read && Number.isSafeInteger(read)) evidence.watermarks.set(scope, BigInt(read));
      if (!keys || !times || times.length !== keys.length) return;
      keys.forEach((key, i) => {
        if (Number.isSafeInteger(times[i])) evidence.positions.set(key, { scope, through: BigInt(times[i]) });
      });
    }
    const messages: Items = new Map();
    const chats: Items = new Map();
    const unavailable: Items = new Map();
    for (const bot of bots) {
      if (bot.hiddenAt || bot.status === 'archived' || bot.status === 'deleting') continue;
      counts[bot.id] = remainingMessages('bot', bot.canonicalSessionId ?? '', main[bot.id] ?? 0,
        bot.unreadMessageIds, hidden, messages, bot.id);
      record(evidence, JSON.stringify(['bot', bot.id]), getBotLastReadAt(bot.id), bot.unreadMessageTimes,
        bot.unreadMessageIds?.map(id => JSON.stringify(['bot', bot.canonicalSessionId, id])));
      for (const topic of bot.sessions) {
        record(evidence, JSON.stringify(['topic', topic.id]), getBotLastReadAt(botDmThreadReadKey(topic.id)), topic.unreadMessageTimes,
          topic.unreadMessageIds?.map(id => JSON.stringify(['topic', topic.id, id])));
        if (isOpenableBotTopic(topic)) counts[bot.id] += remainingMessages('topic', topic.id,
          topic.unreadCount ?? 0, topic.unreadMessageIds, hidden, messages);
      }
    }
    for (const group of groups) {
      if (group.archived) continue;
      groupMarks(group, empty, chats);
      const scope = (root: string) => groupScope(group.id, root);
      if (group.serverUnread) {
        for (const event of group.unreadEvents ?? []) {
          if (validSeq(event.seq)) {
            groupEvidence.positions.set(groupKey(group.id, event.root, event.id),
              { scope: scope(event.root), through: BigInt(event.seq) });
          }
        }
        for (const read of group.unreadReadPositions ?? []) {
          if (validSeq(read.seq)) groupEvidence.watermarks.set(scope(read.root), BigInt(read.seq));
        }
      } else {
        const read = getBotLastReadAt(botGroupReadKey(group.id));
        record(groupEvidence, scope(''), read, group.incomingMessageTimes?.map(time => Date.parse(time)),
          group.incomingMessageIds?.map(id => groupKey(group.id, '', id)));
      }
    }
    for (const bot of remote) if (isRemoteBotUnread(bot)) unavailable.set('remote:' + remoteBotKey(bot), null);
    return { counts, messages, chats, unavailable, evidence, groupEvidence };
  }, [bots, main, groups, remote, revision, hidden]);
  useLocalUnreadSource(messages, 'partners', unreadSnapshot(source), evidence);
  useLocalUnreadSource(chats, 'groups', unreadSnapshot(groups), groupEvidence);
  useLocalUnreadSource(unavailable, 'remote', unreadSnapshot(remote));
  return { unread: counts, groupUnread: (group: BotGroupSummary) => groupMarks(group, hidden) };
}
