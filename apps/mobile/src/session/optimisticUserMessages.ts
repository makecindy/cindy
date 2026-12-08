import type { QueuedRemoteMessage, RemoteMessage } from './types';
import { historyViewLeaves, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { remoteMessageCompletesTurn } from './messageNormalize';
import { pendingSendBubbleText } from './pendingSendItems';

function authoritativeHistoryMessages(
  snapshot: HistoryViewSnapshot<RemoteMessage>, rawMessages: readonly RemoteMessage[],
): readonly RemoteMessage[] {
  return isHistoryViewUnavailable(snapshot.error) ? rawMessages
    : snapshot.ready ? historyViewLeaves(snapshot.items)
      .flatMap((item) => item.type === 'messages' ? item.messages : []) : [];
}

export function confirmedHistoryUserClientIds(
  snapshot: HistoryViewSnapshot<RemoteMessage>, rawMessages: readonly RemoteMessage[],
): ReadonlySet<string> {
  return new Set(authoritativeHistoryMessages(snapshot, rawMessages)
    .filter((message) => message.role === 'user').map((message) => message.clientId));
}

export function repliedHistoryUserClientIds(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  rawMessages: readonly RemoteMessage[],
  confirmedOutbox?: { sessionId: string; clientIds: ReadonlySet<string> },
): ReadonlySet<string> {
  const confirmed = confirmedHistoryUserClientIds(snapshot, rawMessages);
  const replied = new Set<string>();
  for (const source of [authoritativeHistoryMessages(snapshot, rawMessages), rawMessages]) {
    source.forEach((message, index) => {
      if (message.role === 'user' && confirmed.has(message.clientId) && index < source.length - 1) {
        replied.add(message.clientId);
      }
    });
  }
  if (!confirmedOutbox?.clientIds.size) return replied;
  let confirmedInput: string | undefined;
  for (const message of rawMessages) {
    if (message.sessionId !== confirmedOutbox.sessionId) continue;
    if (message.role === 'user') {
      confirmedInput = confirmedOutbox.clientIds.has(message.clientId) ? message.clientId : undefined;
    } else if (confirmedInput && remoteMessageCompletesTurn(message)) {
      replied.add(confirmedInput);
      confirmedInput = undefined;
    }
  }
  return replied;
}

export interface OptimisticUserMessage {
  message: RemoteMessage;
  precedingClientIds: ReadonlySet<string>;
}

export function appendOptimisticUserMessage(
  current: readonly OptimisticUserMessage[],
  messages: readonly RemoteMessage[],
  queued: QueuedRemoteMessage,
  sessionId: string,
  observedMessages: readonly RemoteMessage[] = [],
): readonly OptimisticUserMessage[] {
  if (current.some((entry) => entry.message.clientId === queued.clientId)
    || messages.some((message) => message.clientId === queued.clientId)
    || observedMessages.some((message) => message.clientId === queued.clientId)) return current;
  const source = queued.chatMessage;
  return [...current, {
    message: {
      id: queued.clientId, clientId: queued.clientId, sessionId, role: 'user',
      createdAt: source.createdAt, toolUseId: null, agentMeta: null,
      content: { ...source, text: pendingSendBubbleText(queued) },
    },
    precedingClientIds: new Set([
      ...observedMessages.map((message) => message.clientId),
      ...messages.map((message) => message.clientId),
      ...current.map((entry) => entry.message.clientId),
    ]),
  }];
}

export function projectOptimisticUserMessages(
  messages: readonly RemoteMessage[],
  optimistic: readonly OptimisticUserMessage[],
): readonly RemoteMessage[] {
  if (optimistic.length === 0) return messages;
  const result = [...messages];
  for (let index = 0; index < optimistic.length; index++) {
    const entry = optimistic[index];
    const nextSend = optimistic[index + 1];
    const echo = result.findIndex((message) => message.clientId === entry.message.clientId);
    const message = echo < 0 ? entry.message : result.splice(echo, 1)[0];
    let after = -1;
    for (let index = 0; index < result.length; index++) {
      if (entry.precedingClientIds.has(result[index].clientId)) after = index;
    }
    while (result[after + 1]?.role === 'agent_switch'
      && (!nextSend || nextSend.precedingClientIds.has(result[after + 1].clientId))) after++;
    result.splice(after + 1, 0, message);
  }
  return result;
}

export function reconcileOptimisticUserMessages(
  current: readonly OptimisticUserMessage[],
  messages: readonly RemoteMessage[],
  activeClientIds: ReadonlySet<string>,
  confirmedClientIds: ReadonlySet<string>,
): readonly OptimisticUserMessage[] {
  if (current.length === 0) return current;
  const echoed = new Map(messages.map((message) => [message.clientId, message]));
  const remaining = current.filter(({ message }) => !confirmedClientIds.has(message.clientId)
    && (activeClientIds.has(message.clientId) || echoed.has(message.clientId))).map((entry) => {
      const echo = echoed.get(entry.message.clientId);
      return echo && echo !== entry.message ? { ...entry, message: echo } : entry;
    });
  return remaining.length === current.length && remaining.every((entry, index) => entry === current[index])
    ? current : remaining;
}
