import type { QueuedRemoteMessage, RemoteMessage } from './types';
import { historyViewLeaves, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { findOutboxHistoryInsertionIndex, findOutboxTimelineInsertionIndex, historySnapshotAgedOutAnchor, matchesOutboxHostPredecessor, readOutboxTimelineOrder, type DurableHistoryAnchor, type DurableOutboxRecord } from './durableOutbox';
import { readMessageStreaming, remoteMessageCompletesTurn } from './messageNormalize';
import { isHostMessageRow } from './messagePaging';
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
  pending?: { sessionId: string; clientIds: ReadonlySet<string> },
  agedOutClientIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  const confirmed = userClientIds(authoritativeHistoryMessages(snapshot, rawMessages));
  if (!snapshot.ready) return confirmed;
  for (const id of agedOutClientIds ?? []) confirmed.add(id);
  // A lookup can retire the outbox entry before the vanished queue row is reconciled.
  if (pending?.clientIds.size) {
    for (const row of rawMessages) {
      if (row.sessionId === pending.sessionId && row.role === 'user' && pending.clientIds.has(row.clientId)
        && !confirmed.has(row.clientId) && isHostMessageRow(row) && historySnapshotAgedOutAnchor(snapshot, row)) {
        confirmed.add(row.clientId);
      }
    }
  }
  return confirmed;
}

function userClientIds(messages: readonly RemoteMessage[]): Set<string> {
  return new Set(messages.filter((message) => message.role === 'user').map((message) => message.clientId));
}

function hasCompletedReplyAfterHistoryInput(
  input: RemoteMessage,
  history: readonly RemoteMessage[],
  live: readonly RemoteMessage[],
): boolean {
  const anchor = readOutboxTimelineOrder(input);
  if (!isHostMessageRow(input) || !anchor || anchor === 'live') return false;
  const historyIds = new Set(history.map(row => row.clientId));
  for (const message of live) {
    if (message.sessionId !== input.sessionId || historyIds.has(message.clientId)) continue;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const order = readOutboxTimelineOrder(message);
    if (!order || order === 'live') {
      if (message.role === 'user') return false;
      continue;
    }
    const delta = order.ms - anchor.ms || (order.rowid !== undefined && anchor.rowid !== undefined
      ? order.rowid - anchor.rowid : 0);
    if (delta < 0) continue;
    if (message.role === 'user') return false;
    if (delta > 0 && isHostMessageRow(message) && !readMessageStreaming(message)
      && remoteMessageCompletesTurn(message)) return true;
  }
  return false;
}

export function repliedHistoryUserClientIds(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  rawMessages: readonly RemoteMessage[],
  confirmedOutbox?: { sessionId: string; clientIds: ReadonlySet<string> },
): ReadonlySet<string> {
  const history = authoritativeHistoryMessages(snapshot, rawMessages);
  const confirmed = userClientIds(history);
  const replied = new Set<string>();
  for (const source of [history, rawMessages]) {
    source.forEach((message, index) => {
      if (message.role === 'user' && confirmed.has(message.clientId) && index < source.length - 1) {
        replied.add(message.clientId);
      }
    });
  }
  if (!confirmedOutbox?.clientIds.size) return replied;
  const tail = history.at(-1);
  if (tail?.role === 'user' && tail.sessionId === confirmedOutbox.sessionId
    && confirmedOutbox.clientIds.has(tail.clientId) && !replied.has(tail.clientId)
    && hasCompletedReplyAfterHistoryInput(tail, history, rawMessages)) {
    replied.add(tail.clientId);
  }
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
  historyAnchor?: DurableHistoryAnchor;
  firstInSession?: true;
  afterCreatedAt?: string;
  afterRowid?: number;
  usesTimelineAnchor?: true;
}

export function mergeAnchoredOutboxOptimisticUsers(
  current: readonly OptimisticUserMessage[],
  records: readonly DurableOutboxRecord[],
  sessionId: string,
  hiddenClientIds: ReadonlySet<string>,
  queuedClientIds: ReadonlySet<string>,
): readonly OptimisticUserMessage[] {
  if (records.length === 0) return current;
  const existingIds = new Set<string>(current.map((entry) => entry.message.clientId));
  const added: OptimisticUserMessage[] = [];
  for (const record of records) {
    const clientId = record.item.clientId;
    if (
      isHiddenPendingQueueClientId(clientId)
      || existingIds.has(clientId)
      || hiddenClientIds.has(clientId)
      || queuedClientIds.has(clientId)
      || record.cancelRequested
      || record.suspended
    ) continue;
    const dispatched = record.state === 'host-owned'
      || record.state === 'sending'
      || record.state === 'confirming'
      || Boolean(record.historyConfirmation)
      || Boolean(record.historyAnchor);
    const timelineAnchor = record.timelineAnchor
      ?? (record.creation ? { firstInSession: true as const } : undefined);
    if (!dispatched || (!record.historyAnchor && !timelineAnchor)) continue;
    existingIds.add(clientId);
    const createdAt = record.historyAnchor?.createdAt
      ?? (Number.isFinite(record.createdAt) ? new Date(record.createdAt).toISOString() : '');
    added.push({
      message: {
        id: clientId,
        clientId,
        sessionId,
        role: 'user',
        createdAt,
        ...(record.historyAnchor ? { rowid: record.historyAnchor.rowid } : {}),
        toolUseId: null,
        agentMeta: null,
        content: { text: record.item.text },
      },
      precedingClientIds: new Set(timelineAnchor?.precedingClientIds ?? []),
      ...(timelineAnchor ? { usesTimelineAnchor: true as const } : {}),
      ...(record.historyAnchor ? { historyAnchor: record.historyAnchor } : {}),
      ...(timelineAnchor?.firstInSession ? { firstInSession: true as const } : {}),
      ...(timelineAnchor?.afterCreatedAt ? { afterCreatedAt: timelineAnchor.afterCreatedAt } : {}),
      ...(timelineAnchor?.afterRowid !== undefined ? { afterRowid: timelineAnchor.afterRowid } : {}),
    });
  }
  return added.length === 0 ? current : [...current, ...added];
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
  const syntheticRows = new Set<RemoteMessage>();
  let minAnchoredIndex = 0;
  for (let index = 0; index < optimistic.length; index++) {
    const entry = optimistic[index];
    const nextSend = optimistic[index + 1];
    const echo = result.findIndex((message) => message.clientId === entry.message.clientId);
    const echoRow = result[echo];
    const echoHasHostOrder = entry.historyAnchor
      ? echoRow?.createdAt === entry.historyAnchor.createdAt && echoRow?.rowid === entry.historyAnchor.rowid
      : entry.usesTimelineAnchor === true;
    if (echoRow?.role === 'user' && echoHasHostOrder) {
      minAnchoredIndex = Math.max(minAnchoredIndex, echo + 1);
      continue;
    }
    const message = echo < 0 ? entry.message : result.splice(echo, 1)[0];
    if (echo >= 0 && echo < minAnchoredIndex) minAnchoredIndex--;
    if (echo < 0 && !entry.historyAnchor) syntheticRows.add(message);

    if (entry.historyAnchor) {
      const insertAt = findOutboxHistoryInsertionIndex(result, minAnchoredIndex, entry.historyAnchor,
        (row) => syntheticRows.has(row) ? undefined : readOutboxTimelineOrder(row));
      result.splice(insertAt, 0, message);
      minAnchoredIndex = insertAt + 1;
      continue;
    }

    if (entry.firstInSession) {
      let insertAt = minAnchoredIndex;
      while (result[insertAt]?.role === 'agent_switch'
        && (!nextSend || nextSend.precedingClientIds.has(result[insertAt].clientId))) insertAt++;
      result.splice(insertAt, 0, message);
      minAnchoredIndex = insertAt + 1;
      continue;
    }

    const anchored = entry.afterCreatedAt !== undefined || entry.usesTimelineAnchor === true;
    let insertAt = anchored
      ? findOutboxTimelineInsertionIndex(result, minAnchoredIndex, result.length, entry,
        (row) => syntheticRows.has(row) ? undefined : readOutboxTimelineOrder(row),
        (row) => !syntheticRows.has(row) && matchesOutboxHostPredecessor(row, entry.precedingClientIds))
      : result.findLastIndex((row) => entry.precedingClientIds.has(row.clientId)) + 1;
    while (result[insertAt]?.role === 'agent_switch'
      && (!nextSend || nextSend.precedingClientIds.has(result[insertAt].clientId))) insertAt++;
    result.splice(insertAt, 0, message);
    if (anchored) minAnchoredIndex = insertAt + 1;
    else if (insertAt < minAnchoredIndex) minAnchoredIndex++;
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
