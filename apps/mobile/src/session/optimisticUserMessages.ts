import type { QueuedRemoteMessage, RemoteMessage } from './types';
import { historyViewLeaves, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { findOutboxHistoryInsertionIndex, isOutboxHostTimelineRow, readOutboxTimelineOrder, type DurableHistoryAnchor, type DurableOutboxRecord } from './durableOutbox';
import { remoteMessageCompletesTurn } from './messageNormalize';
import { pendingSendBubbleText } from './pendingSendItems';

function authoritativeHistoryMessages(
  snapshot: HistoryViewSnapshot<RemoteMessage>, rawMessages: readonly RemoteMessage[],
): readonly RemoteMessage[] {
  return isHistoryViewUnavailable(snapshot.error) ? rawMessages
    : snapshot.ready ? historyViewLeaves(snapshot.items)
      .flatMap((item) => item.type === 'messages' ? item.messages : []) : [];
}

/** A raw push is not a handoff: the first history page may still predate it. */
export function confirmedHistoryUserClientIds(
  snapshot: HistoryViewSnapshot<RemoteMessage>, rawMessages: readonly RemoteMessage[],
): ReadonlySet<string> {
  return new Set(authoritativeHistoryMessages(snapshot, rawMessages)
    .filter((message) => message.role === 'user').map((message) => message.clientId));
}

/**
 * 已确认、且其后已出现任何消息(turn 已跑过)的用户消息 clientId。
 *
 * 被控端先落库用户行、再跑派发前钩子,之后才有运行信号;只「已确认」不代表已开跑。
 * 已在权威历史中的用户行可用实时后续活动判断已交接。历史页还没追上时，只有经同设备
 * 待发记录确认的用户行和属于它的轮次结束标记，才能提前收起活动条。
 */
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

/** Page-local transcript slots, never persisted or sent over device-link. */
export interface OptimisticUserMessage {
  message: RemoteMessage;
  precedingClientIds: ReadonlySet<string>;
  /** Exact Host (createdAt, rowid) when an outbox send has already been observed on the host. */
  historyAnchor?: DurableHistoryAnchor;
  /** True when the send is known to be the first message of a new or confirmed-empty task. */
  firstInSession?: true;
  /** Newest host-domain `createdAt` visible before this idle send. */
  afterCreatedAt?: string;
  usesTimelineAnchor?: true;
}

/**
 * Restore turn boundaries for handed-off / in-flight durable outbox rows after
 * leaving and reopening a task before history catches up. Participating before
 * message grouping prevents the previous turn's final reply from folding into
 * the next turn's work group while keeping search/media/share strictly durable.
 */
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
    });
  }
  return added.length === 0 ? current : [...current, ...added];
}

/** Reserve a user row synchronously before enqueue, as Desktop does. */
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
      // This is the pending bubble's visible label, including synthetic-action
      // masking. Its authoritative body replaces it on echo.
      content: { ...source, text: pendingSendBubbleText(queued) },
    },
    precedingClientIds: new Set([
      // History rows may be visible without ever entering the raw push store.
      // Keep both those observed rows and pushes received since the last render.
      ...observedMessages.map((message) => message.clientId),
      ...messages.map((message) => message.clientId),
      ...current.map((entry) => entry.message.clientId),
    ]),
  }];
}

function placeEchoBeforeAdjacentLiveRows(messages: RemoteMessage[], echoIndex: number, lowerBound: number): number {
  let insertAt = echoIndex;
  while (insertAt > lowerBound && readOutboxTimelineOrder(messages[insertAt - 1]) === 'live') insertAt--;
  if (insertAt !== echoIndex) {
    const [echo] = messages.splice(echoIndex, 1);
    messages.splice(insertAt, 0, echo);
  }
  return insertAt;
}

/** Preserve observation order; device clocks are not ordering evidence. */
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
      const insertAt = placeEchoBeforeAdjacentLiveRows(result, echo, minAnchoredIndex);
      minAnchoredIndex = Math.max(minAnchoredIndex, insertAt + 1);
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

    const afterMs = entry.afterCreatedAt ? Date.parse(entry.afterCreatedAt) : NaN;
    const hasAfterMs = Number.isFinite(afterMs);
    const anchored = entry.afterCreatedAt !== undefined || entry.usesTimelineAnchor === true;
    let after = anchored ? minAnchoredIndex - 1 : -1;
    let matchedId = false;
    let hasComparableHostRow = false;
    let liveTail = -1;
    for (let i = 0; i < result.length; i++) {
      const row = result[i];
      const hostRow = anchored && !syntheticRows.has(row) && isOutboxHostTimelineRow(row);
      if ((!anchored || hostRow) && entry.precedingClientIds.has(row.clientId)) {
        after = Math.max(after, i);
        matchedId = true;
      }
      if (hasAfterMs && !syntheticRows.has(row)) {
        const order = readOutboxTimelineOrder(row);
        if (order === 'live') {
          if (i >= minAnchoredIndex && liveTail < 0) liveTail = i;
        } else if (order) {
          hasComparableHostRow = true;
          if (order.ms <= afterMs) after = Math.max(after, i);
        }
      }
    }
    if (anchored && !matchedId && !hasComparableHostRow) {
      const insertAt = liveTail < 0 ? result.length : liveTail;
      result.splice(insertAt, 0, message);
      minAnchoredIndex = insertAt + 1;
      continue;
    }
    // Switching is applied after enqueue but before this send. Its boundary
    // belongs before the reserved bubble; never cross ordinary turn activity.
    // A boundary not observed by the next send belongs to that later send,
    // even when this row already has a DB echo and no reply has arrived yet.
    while (result[after + 1]?.role === 'agent_switch'
      && (!nextSend || nextSend.precedingClientIds.has(result[after + 1].clientId))) after++;
    const insertAt = after + 1;
    result.splice(insertAt, 0, message);
    if (anchored) minAnchoredIndex = insertAt + 1;
    else if (insertAt < minAnchoredIndex) minAnchoredIndex++;
  }
  return result;
}

/** Queue rollback/failure removes the slot; a durable echo hands it to history. */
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
