import { collapseLegacyIdleGapCards, groupTeammateProcess, isSteerUserRow, isSubagentInternalMessage } from '@cindy/maker-shared/message-render';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { botTaskResultKey, readBotCollaborationMeta } from '@cindy/maker-shared/botCollaboration';
import { orderPendingHandoffLiveMessages, precedingAssistantAnchors } from '@cindy/maker-shared/message-window';
import { HISTORY_GAP_SPLIT_MS } from '@/lib/historyGap';
import { isCloudScrollbackMessage, mergeCloudPrependMessages } from '@/features/bots/useCompanionCloudScrollback';
import { collectBotTurnContinuations } from '@cindy/maker-shared/botTimeline';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  isCompletedAssistantMessage,
  renderItemStartMs,
  renderItemEndMs,
  type MessageRenderItem,
  type RenderItem,
  type WorkGroupChildItem,
} from '@/components/chat/messageWorkGroups';

type WorkGroupItem = Extract<RenderItem, { type: 'work_group' }>;

function itemSpanStartMs(item: RenderItem): number | null {
  if (item.type === 'work_group') {
    if (typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)) {
      return item.startedAtMs;
    }
    return renderItemStartMs(item);
  }
  return renderItemStartMs(item);
}

function itemSpanEndMs(item: RenderItem): number | null {
  if (item.type === 'work_group') {
    const childEnd = renderItemEndMs(item);
    const recordedEnd =
      typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)
      && typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)
        ? item.startedAtMs + Math.max(0, item.durationMs)
        : null;
    if (recordedEnd !== null && childEnd !== null) return Math.max(recordedEnd, childEnd);
    return recordedEnd ?? childEnd;
  }
  return renderItemEndMs(item);
}

export function botTurnContinuations(items: readonly RenderItem[]): ReadonlySet<string> {
  return collectBotTurnContinuations(items, item => ({
    kind: item.type === 'work_group' ? 'process'
      : item.type === 'message' ? item.message.role === 'assistant' && !item.message.systemCardType ? 'reply'
        : ['bot-session-task', 'bot-session-task-result', 'bot-session-task-message', 'bot-direct-message']
          .includes(item.message.systemCardType ?? '') ? 'artifact' : 'boundary'
      : item.type === 'fork_origin' ? 'boundary' : 'artifact',
    completed: isProse(item) && item.message.turnCompleted === true,
    start: itemSpanStartMs(item),
    end: itemSpanEndMs(item),
  }));
}

export function latestBotAvatarItemKey(
  items: readonly RenderItem[],
  continuations: ReadonlySet<string>,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === 'message' && item.message.role === 'user') return null;
    if (continuations.has(item.key)) continue;
    if (item.type === 'work_group') return item.key;
    if (item.type === 'message' && item.message.role === 'assistant' && !item.message.systemCardType) return item.key;
  }
  return null;
}

export function botTimeGroupRows(
  items: readonly RenderItem[],
  groups: ReadonlyMap<string, number>,
  continuations: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const timestamps = new Map<string, number>();
  if (groups.size === 0) return timestamps;
  let processKey: string | null = null;
  for (const item of items) {
    if (item.type === 'work_group') {
      if (!processKey || !continuations.has(item.key)) processKey = item.key;
      continue;
    }
    if (item.type !== 'message') continue;
    const { role } = item.message;
    const reply = isProse(item);
    const timestamp = groups.get(item.message.clientId);
    if (timestamp !== undefined) {
      const key = reply && continuations.has(item.key) ? processKey ?? item.key : item.key;
      timestamps.set(key, timestamp);
    }
    if (timestamp !== undefined || reply || role === 'user') processKey = null;
  }
  return timestamps;
}

export function botUnreadBoundaryItemKey(
  items: readonly RenderItem[],
  unreadClientId: string | null,
  continuations: ReadonlySet<string>,
): string | null {
  if (!unreadClientId) return null;
  let ownerKey: string | null = null;
  for (const item of items) {
    const portraitRow = item.type === 'work_group' || isProse(item);
    if (portraitRow && (ownerKey === null || !continuations.has(item.key))) ownerKey = item.key;
    if (item.type === 'message' && item.message.clientId === unreadClientId) {
      return (portraitRow ? ownerKey : null) ?? item.key;
    }
  }
  return null;
}

function isProse(item: RenderItem): item is MessageRenderItem {
  return item.type === 'message' && item.message.role === 'assistant'
    && !item.message.systemCardType;
}

function hasAttachments(message: ChatMessage): boolean {
  return Boolean(message.images?.length || message.files?.length);
}

function expandWorkGroups(items: readonly RenderItem[]): RenderItem[] {
  return items.flatMap((item): RenderItem[] =>
    item.type === 'work_group' ? expandWorkGroups(item.children) : [item]);
}

function withoutProcessFolds(items: readonly RenderItem[]): RenderItem[] {
  if (!items.some(item => item.type === 'work_group' && item.openTail !== undefined)) return items as RenderItem[];
  return items.flatMap((item): RenderItem[] =>
    item.type === 'work_group' && item.openTail !== undefined ? item.children : [item]);
}

function withoutPrivateProse<T extends RenderItem>(items: readonly T[]): T[] {
  return items.filter(item => !(isProse(item) && item.message.botPrivateReply))
    .map(item => {
      if (item.type !== 'work_group') return item;
      const children = withoutPrivateProse(item.children);
      return children.length === item.children.length && children.every((child, index) => child === item.children[index])
        ? item : { ...item, children };
    });
}

export function simplifyBotRenderItems(
  items: readonly RenderItem[],
  isStreaming: boolean,
  _visibleGeneratedFileKeys?: ReadonlySet<string>,
  tailReplyIds?: ReadonlySet<string>,
  keepHiddenBoundaries = false,
): RenderItem[] {
  const result: RenderItem[] = [];
  let window: RenderItem[] = [];
  let previousEnd: number | null = null;
  for (const item of withoutPrivateProse(withoutProcessFolds(items))) {
    const start = itemSpanStartMs(item);
    const end = itemSpanEndMs(item);
    const userBoundary = item.type === 'message' && item.message.role === 'user';
    if (!userBoundary && previousEnd !== null && start !== null
      && start - previousEnd > HISTORY_GAP_SPLIT_MS) {
      result.push(...projectWindow(window, tailReplyIds, keepHiddenBoundaries));
      window = [];
    }
    window.push(item);
    if (userBoundary) previousEnd = end ?? previousEnd;
    else if (end !== null) previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
  }
  result.push(...projectWindow(window, tailReplyIds, keepHiddenBoundaries));
  const attached = new Set(result.flatMap(item => item.type === 'message'
    && item.message.role === 'assistant' && item.message.turnCompleted === true && item.message.content.trim()
    ? (item.message.botTaskResults ?? []).map(botTaskResultKey) : []));
  const lastSealedIndex = result.findLastIndex(item => isProse(item) && isCompletedAssistantMessage(item.message));
  const lastUserIndex = result.findLastIndex(item => item.type === 'message'
    && item.message.role === 'user' && item.message.delivery !== 'steer');
  const fallbackReceipts: RenderItem[] = [];
  const visible = result.filter((item, index) => {
    if (item.type !== 'message' || item.message.systemCardType !== 'bot-session-task-result') return true;
    const card = readBotCollaborationMeta(item.message.systemCardData);
    if (!card?.result) return true;
    if (attached.has(botTaskResultKey(card))) return false;
    if (index < Math.max(lastSealedIndex, lastUserIndex)) return true;
    if (!isStreaming) fallbackReceipts.push(item);
    return false;
  });
  return [...visible, ...fallbackReceipts];
}

export function botProcessItems(
  items: readonly RenderItem[],
  isStreaming: boolean,
  tailReplyIds?: ReadonlySet<string>,
): RenderItem[] {
  const projected = simplifyBotRenderItems(items, isStreaming, undefined, tailReplyIds, true);
  const addressed = new Set<RenderItem>();
  let sealed = false;
  for (let i = projected.length - 1; i >= 0; i--) {
    const item = projected[i]!;
    if (!isProse(item) || item.message.assistantPhase === 'commentary') { sealed = false; continue; }
    sealed ||= isCompletedAssistantMessage(item.message) || item.message.assistantPhase === 'final_answer';
    if (sealed) addressed.add(item);
  }
  const lastUser = projected.findLastIndex(item => item.type === 'message' && item.message.role === 'user'
    && (isHiddenTurnBoundary(item) || (!item.message.isSyntheticTrigger && !item.message.systemCardType)));
  const lastCompleted = projected.findLastIndex(item => isProse(item) && isCompletedAssistantMessage(item.message));
  const liveItems = new Set(isStreaming ? projected.slice(Math.max(lastUser, lastCompleted) + 1) : []);
  return groupTeammateProcess(projected, {
    children: item => item.type === 'work_group' ? item.children : undefined,
    isProgress: item => !addressed.has(item) && isProse(item) && !isCompletedAssistantMessage(item.message)
      && item.message.assistantPhase !== 'final_answer' && !item.message.explicitDelivery
      && !item.message.sourceGroup && !hasRichAnswer(item.message.content)
      && (item.message.assistantPhase === 'commentary' || (liveItems.has(item))),
    isRecovery: item => item.type === 'message' && ['auto-resume', 'context-rebuild'].includes(item.message.systemCardType ?? ''),
    start: itemSpanStartMs, end: itemSpanEndMs,
    isReply: isProse,
    isHiddenBoundary: isHiddenTurnBoundary,
    isBoundaryStart: item => item.type === 'message' && item.message.role === 'user'
      && !isSteerUserRow(item.message) && !item.message.systemCardType,
    streaming: item => item.type === 'work_group' ? item.isStreaming === true
      : liveItems.has(item),
    create: (children, key, streaming, start, end) => ({ type: 'work_group', teammateJournal: true, key,
      children: collapseLegacyIdleGapCards(children as WorkGroupChildItem[],
        child => child.type === 'message' ? child.message : undefined), isStreaming: streaming,
      ...(start !== null ? { startedAtMs: start } : {}),
      ...(start !== null && end !== null ? { durationMs: Math.max(0, end - start) } : {}) }),
  });
}

export function latestSettledAssistantMs(items: readonly RenderItem[]): number {
  let latest = 0;
  for (const item of items) {
    if (item.type !== 'message') continue;
    const { message } = item;
    if (message.role !== 'assistant' || message.isStreaming) continue;
    const stamp = Date.parse(message.createdAt ?? '');
    if (Number.isFinite(stamp) && stamp > latest) latest = stamp;
  }
  return latest;
}

function hasWorkContent(item: RenderItem): boolean {
  if (item.type === 'work_group') return Boolean(item.deferred) || item.children.some(hasWorkContent);
  if (isProse(item)) return Boolean(item.message.content.trim()) || hasAttachments(item.message);
  return true;
}

function liftRepliesFromWorkGroup(
  group: WorkGroupItem,
  isReply: (message: ChatMessage) => boolean,
): RenderItem[] {
  if (!group.children.some((child) => isProse(child) && isReply(child.message))) return [group];
  const out: RenderItem[] = [];
  let pending: WorkGroupChildItem[] = [];
  let chunk = 0;
  let previousReplyEnd: number | null = null;
  const groupEnd = group.startedAtMs !== undefined && group.durationMs !== undefined
    ? group.startedAtMs + group.durationMs : null;
  const flush = (nextReply: MessageRenderItem | null) => {
    if (pending.length === 0) return;
    if (!group.deferred && pending.length === 1 && pending[0].type === 'work_group') {
      out.push(pending[0]);
    } else {
      const starts = pending.map(itemSpanStartMs).filter((ms): ms is number => ms !== null);
      const ends = pending.map(itemSpanEndMs).filter((ms): ms is number => ms !== null);
      const start = chunk === 0
        ? group.startedAtMs ?? (starts.length ? Math.min(...starts) : null)
        : previousReplyEnd ?? (starts.length ? Math.min(...starts) : null);
      const end = nextReply
        ? renderItemStartMs(nextReply)
        : groupEnd ?? (ends.length ? Math.max(...ends) : null);
      const durationMs = start !== null && end !== null && end >= start ? end - start : undefined;
      out.push({
        type: 'work_group',
        key: chunk === 0 ? group.key : `${group.key}~${pending[0].key}`,
        children: pending,
        isStreaming: group.isStreaming,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(start !== null ? { startedAtMs: start } : {}),
        ...(chunk === 0 && group.deferred ? { deferred: group.deferred } : {}),
      });
    }
    chunk += 1;
    pending = [];
  };
  for (const child of group.children) {
    if (isProse(child) && isReply(child.message)) {
      flush(child);
      out.push(child);
      previousReplyEnd = renderItemEndMs(child);
    } else {
      pending.push(child);
    }
  }
  flush(null);
  return out;
}

export function tailReplyClientIds(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  let activityAfter = false;
  let superseded = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (isSubagentInternalMessage(message)) continue;
    const hiddenBefore = message.hiddenThinkingBefore === true;
    const hiddenAfter = message.hiddenThinkingAfter === true;
    if (message.role === 'user') {
      if (isContinuationMessage(message)) {
        superseded = true;
      } else if (!isSteerUserRow(message)) {
        activityAfter = false;
        superseded = false;
      }
      if (hiddenBefore) activityAfter = true;
      continue;
    }
    if (hiddenAfter) {
      activityAfter = true;
      continue;
    }
    if (message.role === 'thinking' || message.role === 'tool_use' || message.role === 'tool_result') {
      activityAfter = true;
      continue;
    }
    if (message.role === 'assistant' && !activityAfter && !superseded
      && !message.parentToolUseId && !message.botPrivateReply && !message.systemCardType
      && message.content.trim() && !message.failedSamplingAttempt && !message.samplingAttemptPending
      && !(message.assistantPhase === 'commentary' && !message.explicitDelivery
        && !hasRichAnswer(message.content))) {
      ids.add(message.clientId);
    }
    if (hiddenBefore) activityAfter = true;
  }
  return ids;
}

export interface BuddyLetterReplyTarget {
  senderSessionId?: string;
  senderTitle?: string | null;
}

export interface BuddyHistoryOverlay {
  pending?: ReadonlySet<string>;
  tail?: ReadonlySet<string>;
}

export function isBuddyTaskLetterMessage(
  message: Pick<ChatMessage, 'role' | 'automationOrigin' | 'hookSource' | 'sourcePlugin'> | undefined,
): boolean {
  return message?.role === 'user'
    && !message.hookSource
    && !message.sourcePlugin
    && message.automationOrigin?.kind === 'session'
    && !message.automationOrigin.orca
    && !message.automationOrigin.groupRequest
    && !message.automationOrigin.groupThread
    && !message.automationOrigin.pluginReply;
}

function isLocalHistoryOverlayRow(message: ChatMessage): boolean {
  return message.isLocalSystemCard === true
    || (message.role === 'user'
      && (message.isPendingPersist === true || Boolean(message.blockedByGhost)
        || Boolean(message.localSendPrecedingClientIds)));
}

function isRenderedHistoryOverlayRow(message: ChatMessage, overlay: BuddyHistoryOverlay): boolean {
  return message.isStreaming === true
    || isLocalHistoryOverlayRow(message)
    || (message.role === 'assistant' && overlay.pending?.has(message.clientId) === true)
    || overlay.tail?.has(message.clientId) === true;
}

function timelineOrderedMessages(
  messages: readonly ChatMessage[],
  historyMessages: readonly ChatMessage[],
  overlay?: BuddyHistoryOverlay,
  cloudMessages: readonly ChatMessage[] = [],
  historyClearedAtMs: number | null = null,
): ChatMessage[] {
  const tailById = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (!tailById.has(message.clientId)) tailById.set(message.clientId, message);
  }
  const historyById = new Map<string, ChatMessage>();
  for (const message of historyMessages) {
    if (!historyById.has(message.clientId)) historyById.set(message.clientId, message);
  }
  const overlaysHistory = (message: ChatMessage) => message.isStreaming === true
    || (message.role === 'assistant' && overlay?.pending?.has(message.clientId) === true)
    || (overlay?.tail?.has(message.clientId) === true && !isLocalHistoryOverlayRow(message));
  const historyIds = new Set(historyMessages.map((message) => message.clientId));
  const restorePendingOrder = (sequence: readonly ChatMessage[]): ChatMessage[] =>
    orderPendingHandoffRows(sequence, overlay?.pending, historyIds);
  const orderedMessages = restorePendingOrder(messages);
  const tailMessages = overlay
    ? orderedMessages.filter((message) => historyById.has(message.clientId)
      || isRenderedHistoryOverlayRow(message, overlay))
    : orderedMessages;
  const effective = (message: ChatMessage) => {
    const tail = tailById.get(message.clientId);
    const history = historyById.get(message.clientId);
    if (!tail || !history) return tail ?? history ?? message;
    return overlaysHistory(tail)
      ? { ...tail, createdAt: history.createdAt ?? tail.createdAt, rowid: history.rowid ?? tail.rowid }
      : history;
  };
  const combined: ChatMessage[] = [];
  const seen = new Set<string>();
  for (const message of [...historyMessages, ...tailMessages]) {
    if (seen.has(message.clientId)) continue;
    seen.add(message.clientId);
    combined.push(effective(message));
  }
  const stamps = combined.map((message) => {
    const stamp = Date.parse(message.createdAt ?? '');
    return Number.isFinite(stamp) ? stamp : null;
  });
  const isLiveOnlyPending = (message: ChatMessage) => message.role === 'assistant'
    && overlay?.pending?.has(message.clientId) === true
    && !historyIds.has(message.clientId);
  if (stamps.every((stamp): stamp is number => stamp !== null)) {
    const sorted = combined
      .map((message, index) => ({ message, index, stamp: stamps[index]! }))
      .filter((entry) => !isLiveOnlyPending(entry.message))
      .sort((a, b) => a.stamp - b.stamp || a.index - b.index)
      .map((entry) => entry.message);
    const combinedById = new Map(combined.map((message) => [message.clientId, message]));
    let historyEnd = -1;
    sorted.forEach((message, index) => {
      if (historyIds.has(message.clientId)) historyEnd = index;
    });
    let previousLiveEnd = historyEnd;
    const placedPending = new Set<string>();
    for (const message of orderedMessages) {
      if (!combinedById.has(message.clientId) || historyIds.has(message.clientId)) continue;
      if (!isLiveOnlyPending(message)) {
        const index = sorted.indexOf(combinedById.get(message.clientId)!);
        if (index >= 0) previousLiveEnd = Math.max(previousLiveEnd, index);
        continue;
      }
      if (placedPending.has(message.clientId)) continue;
      placedPending.add(message.clientId);
      const insertAt = Math.min(previousLiveEnd + 1, sorted.length);
      sorted.splice(insertAt, 0, combinedById.get(message.clientId)!);
      previousLiveEnd = insertAt;
    }
    return mergeCloudPrependMessages(cloudMessages, placeLocalHistoryRows(
      placePrecedingAssistantRows(restorePendingOrder(sorted), orderedMessages, historyIds, overlay),
      tailMessages,
      historyIds,
    ), historyClearedAtMs);
  }
  const historyIndex = new Map<string, number>();
  historyMessages.forEach((message, index) => {
    if (!historyIndex.has(message.clientId)) historyIndex.set(message.clientId, index);
  });
  const anchors: Array<{ message: ChatMessage; history: number; tail: number }> = [];
  let previousHistory = -1;
  tailMessages.forEach((message, tail) => {
    const history = historyIndex.get(message.clientId);
    if (history !== undefined && history > previousHistory) {
      anchors.push({ message: historyMessages[history]!, history, tail });
      previousHistory = history;
    }
  });
  if (anchors.length === 0) {
    return mergeCloudPrependMessages(cloudMessages, placeLocalHistoryRows(
      placePrecedingAssistantRows(restorePendingOrder(combined), orderedMessages, historyIds, overlay),
      tailMessages,
      historyIds,
    ), historyClearedAtMs);
  }
  const ordered: ChatMessage[] = [];
  const emitted = new Set<string>();
  const emit = (message: ChatMessage) => {
    const resolved = effective(message);
    if (emitted.has(resolved.clientId)) return;
    emitted.add(resolved.clientId);
    ordered.push(resolved);
  };
  let historyCursor = 0;
  let tailCursor = 0;
  for (const anchor of anchors) {
    for (; historyCursor < anchor.history; historyCursor++) emit(historyMessages[historyCursor]!);
    for (; tailCursor < anchor.tail; tailCursor++) {
      const message = tailMessages[tailCursor]!;
      if (!historyIds.has(message.clientId) && !isLiveOnlyPending(message)) emit(message);
    }
    emit(anchor.message);
    historyCursor = anchor.history + 1;
    tailCursor = anchor.tail + 1;
  }
  for (; historyCursor < historyMessages.length; historyCursor++) emit(historyMessages[historyCursor]!);
  for (; tailCursor < tailMessages.length; tailCursor++) {
    const message = tailMessages[tailCursor]!;
    if (!historyIds.has(message.clientId) && !isLiveOnlyPending(message)) emit(message);
  }
  for (const message of combined) emit(message);
  return mergeCloudPrependMessages(cloudMessages, placeLocalHistoryRows(
    placePrecedingAssistantRows(restorePendingOrder(ordered), orderedMessages, historyIds, overlay),
    tailMessages,
    historyIds,
  ), historyClearedAtMs);
}

function placePrecedingAssistantRows(
  ordered: readonly ChatMessage[],
  messages: readonly ChatMessage[],
  historyIds: ReadonlySet<string>,
  overlay?: BuddyHistoryOverlay,
): ChatMessage[] {
  const liveAssistantIds = new Set(messages.filter((message) =>
    message.role === 'assistant'
    && (message.isStreaming === true
      || overlay?.pending?.has(message.clientId) === true
      || (overlay?.tail?.has(message.clientId) === true && message.isLocalSystemCard !== true)))
    .map((message) => message.clientId));
  const anchors = precedingAssistantAnchors(
    messages,
    historyIds,
    (message) => message.awaitingPrecedingAssistantIds ?? message.localSendPrecedingClientIds,
    (id) => liveAssistantIds.has(id),
  );
  if (anchors.size === 0) return ordered as ChatMessage[];
  const byId = new Map(ordered.map((message) => [message.clientId, message]));
  const moved = new Set<string>();
  for (const message of messages) {
    const anchorId = anchors.get(message.clientId);
    if (!anchorId || historyIds.has(message.clientId) || !byId.has(message.clientId)) continue;
    moved.add(message.clientId);
  }
  if (moved.size === 0) return ordered as ChatMessage[];
  const placed = ordered.filter((message) => !moved.has(message.clientId));
  for (const message of messages) {
    const anchorId = anchors.get(message.clientId);
    if (!anchorId || !moved.has(message.clientId)) continue;
    const row = byId.get(message.clientId)!;
    const before = placed.findIndex((candidate) => candidate.clientId === anchorId);
    placed.splice(before < 0 ? placed.length : before, 0, row);
  }
  return placed;
}

function placeLocalHistoryRows(
  ordered: readonly ChatMessage[],
  messages: readonly ChatMessage[],
  historyIds: ReadonlySet<string>,
): ChatMessage[] {
  const byId = new Map(ordered.map((message) => [message.clientId, message]));
  const isLocal = (message: ChatMessage) =>
    !historyIds.has(message.clientId) && isLocalHistoryOverlayRow(message);
  if (!ordered.some(isLocal)) return ordered as ChatMessage[];
  const placed = ordered.filter((message) => !isLocal(message));
  const placedIds = new Set(placed.map((message) => message.clientId));
  let beforeClientId: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const row = byId.get(messages[index]!.clientId);
    if (!row) continue;
    if (placedIds.has(row.clientId)) {
      beforeClientId = row.clientId;
      continue;
    }
    if (!isLocal(row)) continue;
    const before = beforeClientId === undefined
      ? -1
      : placed.findIndex((message) => message.clientId === beforeClientId);
    placed.splice(before < 0 ? placed.length : before, 0, row);
    placedIds.add(row.clientId);
    beforeClientId = row.clientId;
  }
  return placed;
}

function orderPendingHandoffRows(
  sequence: readonly ChatMessage[],
  pending: ReadonlySet<string> | undefined,
  historyIds: ReadonlySet<string>,
): ChatMessage[] {
  if (!pending?.size) return [...sequence];
  const liveById = new Map<string, ChatMessage>();
  for (const message of sequence) {
    if (message.role === 'assistant' && !liveById.has(message.clientId)) {
      liveById.set(message.clientId, message);
    }
  }
  return orderPendingHandoffLiveMessages(sequence, pending, liveById, historyIds);
}

export function buddyLetterReplyTargets(
  messages: readonly ChatMessage[],
  historyMessages: readonly ChatMessage[] = [],
  previous?: ReadonlyMap<string, BuddyLetterReplyTarget>,
  overlay?: BuddyHistoryOverlay,
  historyClearedAtMs: number | null = null,
): ReadonlyMap<string, BuddyLetterReplyTarget> {
  const cloudMessages = messages.filter(isCloudScrollbackMessage);
  const localMessages = cloudMessages.length === 0
    ? messages
    : messages.filter((message) => !isCloudScrollbackMessage(message));
  const overlayMessages = overlay
    ? localMessages.filter((message) => isRenderedHistoryOverlayRow(message, overlay))
    : localMessages;
  const ordered = historyMessages.length === 0
    ? mergeCloudPrependMessages(
        cloudMessages,
        orderPendingHandoffRows(overlayMessages, overlay?.pending, new Set()),
        historyClearedAtMs,
      )
    : timelineOrderedMessages(
        localMessages, historyMessages, overlay, cloudMessages, historyClearedAtMs);
  const byClientId = new Map(ordered.map((message) => [message.clientId, message]));
  const targets = new Map<string, BuddyLetterReplyTarget>();
  let turnOpener: ChatMessage | null = null;
  for (const message of ordered) {
    if (isSubagentInternalMessage(message)) continue;
    if (startsNewTurn(message)) {
      turnOpener = message;
      continue;
    }
    if (message.role !== 'assistant' || !message.replyToClientId || message.systemCardType) continue;
    if (message.replyAccess?.length) continue;
    if (!turnOpener || !isBuddyTaskLetterMessage(turnOpener)) continue;
    const target = byClientId.get(message.replyToClientId);
    if (!isBuddyTaskLetterMessage(target) || target?.automationOrigin?.kind !== 'session') continue;
    const senderSessionId = target.automationOrigin.senderSessionId || undefined;
    const senderTitle = target.automationOrigin.senderSessionTitle
      ?? target.automationOrigin.senderBotName
      ?? null;
    const prior = previous?.get(message.clientId);
    targets.set(message.clientId, prior && prior.senderSessionId === senderSessionId
      && prior.senderTitle === senderTitle
      ? prior
      : {
          ...(senderSessionId ? { senderSessionId } : {}),
          senderTitle,
        });
  }
  return targets;
}

function startsNewTurn(message: ChatMessage): boolean {
  return message.role === 'user' && !isSteerUserRow(message) && !isContinuationMessage(message);
}

function isHiddenTurnBoundary(item: RenderItem): boolean {
  return item.type === 'message' && item.message.isSyntheticTrigger === true && startsNewTurn(item.message);
}

function projectWindow(
  items: readonly RenderItem[],
  tailReplyIds: ReadonlySet<string> | undefined,
  keepHiddenBoundaries: boolean,
): RenderItem[] {
  const expanded = expandWorkGroups(items);
  const sealedAnswers = new Set<ChatMessage>();
  let sealedRun = false;
  for (let index = expanded.length - 1; index >= 0; index -= 1) {
    const item = expanded[index];
    if (!isProse(item) || !item.message.content.trim() || item.message.failedSamplingAttempt
      || item.message.assistantPhase === 'commentary') {
      sealedRun = false;
      continue;
    }
    sealedRun ||= isCompletedAssistantMessage(item.message);
    if (sealedRun) sealedAnswers.add(item.message);
  }
  const unloadedAfter = new Set<string>();
  let unknownAfter = false;
  const scanUnknown = (list: readonly RenderItem[]): void => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index]!;
      if (item.type === 'message' && startsNewTurn(item.message)) {
        unknownAfter = false;
        continue;
      }
      if (item.type === 'work_group') {
        if (item.deferred) {
          unknownAfter = true;
          continue;
        }
        scanUnknown(item.children);
        continue;
      }
      if (unknownAfter && item.type === 'message' && item.message.role === 'assistant') {
        unloadedAfter.add(item.message.clientId);
      }
    }
  };
  scanUnknown(items);
  const isAddressedReply = (message: ChatMessage) => Boolean(message.content.trim())
    && !message.failedSamplingAttempt
    && !(message.assistantPhase === 'commentary' && !message.explicitDelivery && !hasRichAnswer(message.content))
    && (hasRichAnswer(message.content) || message.assistantPhase === 'final_answer' || Boolean(message.sourceGroup)
      || Boolean(message.explicitDelivery) || isCompletedAssistantMessage(message) || sealedAnswers.has(message)
      || (tailReplyIds?.has(message.clientId) === true && !unloadedAfter.has(message.clientId)));
  const result: RenderItem[] = [];
  const lifted = items.flatMap((item) => item.type !== 'work_group' ? [item]
    : hasWorkContent(item) ? liftRepliesFromWorkGroup(item, isAddressedReply) : []);
  lifted.forEach((item) => {
    if (item.type === 'turn_changes') return;
    if (item.type === 'message' && item.message.role === 'thinking') return;
    if (item.type === 'message' && item.message.isSyntheticTrigger
      && !(keepHiddenBoundaries && isHiddenTurnBoundary(item))) return;
    if (isProse(item)) {
      if (!item.message.content.trim() && !hasAttachments(item.message) && !hasRichAnswer(item.message.content)) return;
      if (item.message.failedSamplingAttempt) return;
    }
    result.push(item);
  });
  return result;
}
