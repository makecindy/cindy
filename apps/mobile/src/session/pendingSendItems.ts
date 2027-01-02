import { insertUnsentInputs } from '@cindy/maker-shared/agent-input-projection';
import type { UnsentInput } from '@cindy/device-link';
import type { DeferredHistoryWork } from '@cindy/maker-shared/message-window';
import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';
import { isHiddenPendingQueueClientId, queueItemVisibleText, type QueueRowPresentation } from '@cindy/maker-shared/queue';
import { syntheticTriggerKind } from '@cindy/maker-shared/synthetic-trigger';
import {
  isHookSchedulerOrigin,
  readMessageSourceDevice,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
  sanitizeSourceMessageClientId,
  sanitizeSourceName,
  type MessageSourceDevice,
} from '@cindy/maker-shared/message-source';
import { sharedTaskAuthorAccountId, sharedTaskAuthorMemberId, sharedTaskAuthorName } from '@cindy/maker-shared';
import {
  parseChatQuoteSegments,
  stripChatQuoteMarkerLines,
} from '@cindy/maker-shared/chat-quotes';
import { i18n } from '@/i18n';
import { findOutboxHistoryInsertionIndex, findOutboxTimelineInsertionIndex, isLaterOutboxHostOrder, isOutboxHostTimelineRow, matchesOutboxHostPredecessor, outboxHistoryTerminalId, readOutboxTimelineOrder, type OutboxTimelineOrder } from '@/session/durableOutbox';
import type { MobileOutboxDisplayItem, MobileOutboxThumb } from '@/session/sessionOutbox';
import {
  buildVisibleSentInlineTokens,
  type SentInlineToken,
} from '@/session/sentMessageAtoms';
import type { InputProjection, QueuedRemoteMessage } from '@/session/types';
import type { RemoteSessionRunStatus } from '@/session/remoteSessionStore';
import type { ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { queuedMessageReplyQuote } from '@/session/inputProjection';
import { workdirBlockedQueueHeadClientId } from '@/session/inputProjectionError';
import { sentImageGalleryKey, type GetSentMessageImagePreview } from '@/session/sentMessageImagePreviews';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import {
  automationOriginLabel,
  orcaMessageTitle,
  orcaAutoBridgeBatchCount,
  sessionOriginLabel,
  sourceIdText,
  sourcePluginLabel,
} from '@/session/messageSourceLabels';
import { parseOrcaPersistedMessage, readOrcaPersistedSource } from '@/session/orcaCollab';

export type MobilePendingSendPhase =
  | 'queued'
  | 'saving'
  | 'sending'
  | 'settling'
  | 'accepted'
  | 'uploading'
  | 'waiting'
  | 'failed'
  | 'editing';

export type MobilePendingSendSourceKind = 'automation' | 'session' | 'teammate' | 'orca' | 'plugin';

export interface MobilePendingSendSource {
  kind: MobilePendingSendSourceKind;
  label: string;
  idText?: string;
}

export type MobilePendingSendActions = QueueRowPresentation['actions'];
export type MobilePendingSendHoldAction = NonNullable<QueueRowPresentation['holdAction']>;

export interface MobilePendingTaskLetter {
  senderSessionId?: string;
  senderTitle: string | null;
  senderMessageClientId?: string;
}

export interface MobilePendingSendItem {
  type: 'pending_send';
  key: string;
  clientId: string;
  text: string;
  sentInlineTokens: SentInlineToken[];
  phase: MobilePendingSendPhase;
  unsentGeneration?: string;
  pendingDelivery?: boolean;
  historyConfirmation?: MobileOutboxDisplayItem['historyConfirmation'];
  historyAnchor?: MobileOutboxDisplayItem['historyAnchor'];
  timelineAnchor?: MobileOutboxDisplayItem['timelineAnchor'];
  dispatchedOutbox?: true;
  waitingForRemoteAccount?: true;
  held?: true;
  workdirMissing?: true;
  holdAction?: MobilePendingSendHoldAction;
  queueIndex: number | null;
  thumbs: MobileOutboxThumb[];
  fileCount: number;
  fileNames?: string[];
  attachmentCount: number;
  uploadedCount: number;
  uploadKey?: string;
  maintenanceDraft?: MobileOutboxDisplayItem['maintenanceDraft'];
  errorText: string | null;
  hideFailureNotice?: boolean;
  canCancel?: boolean;
  actions: MobilePendingSendActions | null;
  hint: string | null;
  source?: MobilePendingSendSource | null;
  taskLetter?: MobilePendingTaskLetter;
  sourceDevice?: MessageSourceDevice;
  sharedAuthorName?: string;
  waitingFor?: MobilePendingSendWaitingFor;
  sentAt?: number;
  replyQuote?: ChatReplyQuote;
}

export interface MobileMessageListExtraData {
  pendingSendSelectedClientId: string | null;
  shareSelectionActive: boolean;
}

export function buildMobileMessageListExtraData(
  pendingSendSelectedClientId: string | null,
  shareSelectionActive: boolean,
): MobileMessageListExtraData {
  return { pendingSendSelectedClientId, shareSelectionActive };
}

export function isPendingSendItemSelected(
  item: Pick<MobilePendingSendItem, 'actions' | 'canCancel' | 'clientId' | 'phase' | 'queueIndex'>,
  selectedClientId: string | null,
): boolean {
  return isPendingSendItemInteractive(item) && selectedClientId === item.clientId;
}

export function isPendingSendItemInteractive(
  item: Pick<MobilePendingSendItem, 'actions' | 'canCancel' | 'hideFailureNotice' | 'phase' | 'queueIndex'>,
): boolean {
  if (item.phase === 'accepted') return false;
  if (item.phase === 'failed' && item.hideFailureNotice) return false;
  return item.actions !== null
    || (item.canCancel !== false && (item.phase === 'uploading'
      || item.phase === 'failed'
      || ((item.phase === 'sending' || item.phase === 'waiting') && item.queueIndex === null)));
}

export function pendingSendItemKey(clientId: string): string {
  return `message-${clientId}`;
}

export function appendPendingSendItems<T extends { key: string }>(
  rendered: readonly T[],
  pending: readonly MobilePendingSendItem[],
): readonly (T | MobilePendingSendItem)[] {
  if (pending.length === 0) return rendered;
  const renderedKeys = new Set(rendered.map((item) => item.key));
  const remaining = pending.filter((item) => !renderedKeys.has(item.key));
  return remaining.length === 0 ? rendered : [...rendered, ...remaining];
}

function isAgentSwitchRenderItem(item: MobileMessageRenderItem | undefined): boolean {
  return item?.type === 'message' && item.message.source.role === 'agent_switch';
}

function timelineOrderAt(ms: number, rowid?: number): OutboxTimelineOrder {
  return Number.isFinite(ms) ? { ms, rowid } : undefined;
}

function renderGroupTimelineOrder(items: Iterable<OutboxTimelineOrder>): OutboxTimelineOrder {
  let hasLive = false;
  let latest: Exclude<OutboxTimelineOrder, 'live' | undefined> | undefined;
  for (const order of items) {
    if (order === 'live') hasLive = true;
    else if (order && isLaterOutboxHostOrder(order, latest)) latest = order;
  }
  return latest ?? (hasLive ? 'live' : undefined);
}

function renderHistoryGroupTimelineOrder(
  children: readonly MobileMessageRenderItem[], deferred: DeferredHistoryWork | undefined,
): OutboxTimelineOrder {
  return renderGroupTimelineOrder([
    ...children.map(renderItemTimelineOrder),
    ...(deferred?.timelineBoundaries?.map(({ endedAtMs, isStreaming }) =>
      isStreaming ? 'live' as const : endedAtMs > 0 ? timelineOrderAt(endedAtMs) : undefined) ?? []),
  ]);
}

function renderItemTimelineOrder(item: MobileMessageRenderItem): OutboxTimelineOrder {
  switch (item.type) {
    case 'message':
    case 'thinking':
      return readOutboxTimelineOrder(item.message.source);
    case 'tool_group':
    case 'tool_media':
      return renderGroupTimelineOrder(item.tools.map(({ source }) => readOutboxTimelineOrder(source)));
    case 'todo':
    case 'agent_task':
      return timelineOrderAt(Date.parse(item.createdAt ?? ''));
    case 'work_group':
      return renderHistoryGroupTimelineOrder(item.children, item.deferred);
    case 'subagent_group':
      return renderHistoryGroupTimelineOrder(item.childItems, item.deferred);
    case 'silent_turns':
      return renderGroupTimelineOrder(item.turns.flatMap(turn => turn.items.map(renderItemTimelineOrder)));
    case 'pending_send':
      return item.historyAnchor ? timelineOrderAt(Date.parse(item.historyAnchor.createdAt), item.historyAnchor.rowid) : undefined;
    case 'fork_origin':
    case 'history_gap':
    case 'bot_started_tasks':
    case 'turn_changes':
      return undefined;
  }
}

function renderItemMatchesClientIds(
  item: MobileMessageRenderItem,
  targets: ReadonlySet<string>,
): boolean {
  switch (item.type) {
    case 'message':
    case 'thinking':
      return matchesOutboxHostPredecessor(item.message.source, targets)
        || (item.type === 'message' && isOutboxHostTimelineRow(item.message.source)
          && item.collapsedClientIds?.some((id) => targets.has(id)) === true);
    case 'tool_group':
    case 'tool_media': {
      const lastTool = item.tools.at(-1);
      return lastTool !== undefined && matchesOutboxHostPredecessor(lastTool.source, targets);
    }
    case 'agent_task':
      return item.toolCall ? matchesOutboxHostPredecessor(item.toolCall.source, targets) : false;
    case 'work_group':
    case 'subagent_group': {
      const boundaries = item.deferred?.timelineBoundaries;
      if (boundaries?.length) return boundaries.every(({ lastMessageId, isStreaming }) =>
        !isStreaming && targets.has(outboxHistoryTerminalId(lastMessageId)));
      const lastChild = (item.type === 'work_group' ? item.children : item.childItems).at(-1);
      return lastChild !== undefined ? renderItemMatchesClientIds(lastChild, targets)
        : item.type === 'subagent_group' && item.sourceClientId !== undefined && targets.has(item.sourceClientId);
    }
    case 'silent_turns': {
      const lastChild = item.turns.at(-1)?.items.at(-1);
      return lastChild !== undefined && renderItemMatchesClientIds(lastChild, targets);
    }
    case 'pending_send':
      return Boolean(item.historyAnchor) && targets.has(item.clientId);
    default:
      return false;
  }
}

function insertAnchoredOutboxItems(
  timeline: readonly MobileMessageRenderItem[],
  anchored: readonly MobilePendingSendItem[],
): readonly MobileMessageRenderItem[] {
  if (anchored.length === 0) return timeline;
  const result = [...timeline];
  let minCursor = 0;
  while (result[minCursor]?.type === 'fork_origin') minCursor += 1;

  for (const item of anchored) {
    if (item.historyAnchor) {
      let insertAt = findOutboxHistoryInsertionIndex(result, minCursor, item.historyAnchor, renderItemTimelineOrder);
      while (result[insertAt]?.type === 'turn_changes') insertAt += 1;
      result.splice(insertAt, 0, item);
      minCursor = insertAt + 1;
      continue;
    }

    const anchor = item.timelineAnchor;
    if (!anchor) continue;
    if (anchor.firstInSession === true) {
      let insertAt = minCursor;
      while (isAgentSwitchRenderItem(result[insertAt])) insertAt += 1;
      result.splice(insertAt, 0, item);
      minCursor = insertAt + 1;
      continue;
    }

    const idSet = new Set(anchor.precedingClientIds);
    const tailStart = result.findLastIndex(item => item.type !== 'bot_started_tasks'
      && !(item.type === 'pending_send' && item.unsentGeneration)) + 1;
    const end = Math.max(minCursor, tailStart);
    let insertAt = findOutboxTimelineInsertionIndex(result, minCursor, end, anchor,
      renderItemTimelineOrder, item => idSet.size > 0 && renderItemMatchesClientIds(item, idSet));
    while (
      insertAt < end && (result[insertAt]?.type === 'bot_started_tasks'
        || result[insertAt]?.type === 'turn_changes'
        || isAgentSwitchRenderItem(result[insertAt]))
    ) {
      insertAt += 1;
    }
    result.splice(insertAt, 0, item);
    minCursor = insertAt + 1;
  }

  return result;
}
export function mergePendingSendItems(
  rendered: readonly MobileMessageRenderItem[],
  pending: readonly MobilePendingSendItem[],
  optimisticClientIds: ReadonlySet<string>,
  confirmedViewUserClientIds?: ReadonlySet<string>,
): readonly MobileMessageRenderItem[] {
  if (pending.length === 0) return rendered;
  const byKey = new Map(pending.map((item) => [item.key, item]));
  const replaced = optimisticClientIds.size === 0 && !pending.some((item) => item.historyConfirmation)
    ? rendered
    : rendered.map((item) => {
      if (item.type !== 'message' || item.message.kind !== 'user') return item;
      const entry = byKey.get(item.key);
      if (!entry || (entry.historyConfirmation && confirmedViewUserClientIds?.has(item.message.source.clientId))) return item;
      if (optimisticClientIds.has(item.message.source.clientId)) return entry;
      return entry.historyConfirmation ? { ...item, historyConfirmation: entry.historyConfirmation } : item;
    });
  const retained = pending.filter(item => item.unsentGeneration);
  const anchoredOutbox = pending.filter(
    item => !item.unsentGeneration && item.dispatchedOutbox && (item.historyAnchor || item.timelineAnchor),
  );
  if (retained.length === 0 && anchoredOutbox.length === 0) return appendPendingSendItems(replaced, pending);
  const seen = new Set(replaced.map(item => item.key));
  const unsent = retained.filter(item => !seen.has(item.key));
  let timeline = unsent.length === 0
    ? replaced
    : insertUnsentInputs<MobileMessageRenderItem>(replaced, unsent,
      item => item.type === 'message' && item.message.kind === 'user'
        ? Date.parse(item.message.source.createdAt ?? '') : NaN,
      item => item.type === 'pending_send' ? item.sentAt ?? NaN : NaN);
  for (const item of unsent) seen.add(item.key);
  const unrenderedAnchored = anchoredOutbox.filter(item => !seen.has(item.key));
  timeline = insertAnchoredOutboxItems(timeline, unrenderedAnchored);
  return appendPendingSendItems(timeline, pending);
}

type PendingSendTextSource = Pick<QueuedRemoteMessage, 'text' | 'chatMessage'>
  & Partial<Pick<QueuedRemoteMessage, 'clientId' | 'persistedContent' | 'files' | 'origin'>>;

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function pendingSendAgentText(item: PendingSendTextSource): string {
  const origin = readRecord(item.origin);
  if (origin?.kind === 'orca') {
    if (typeof origin.displayText === 'string') return origin.displayText;
    const persisted = parseOrcaPersistedMessage(item.persistedContent);
    if (persisted) return persisted.body;
  }
  const visible = queueItemVisibleText(item);
  return origin?.kind === 'session' ? forwardedRequestDisplayText(visible) : visible;
}

function pendingSendSyntheticKind(
  item: PendingSendTextSource,
  visibleText: string,
): 'continue' | 'generic' | null {
  return syntheticTriggerKind(item.text ?? '') ?? syntheticTriggerKind(visibleText);
}

export function pendingSendBubbleText(item: PendingSendTextSource): string {
  const agentText = pendingSendAgentText(item);
  const visibleText = item.chatMessage.quotesEncoded === true
    ? stripChatQuoteMarkerLines(agentText)
    : agentText;
  const kind = pendingSendSyntheticKind(item, visibleText);
  if (kind === 'continue') return i18n.t('message.queue.continueSystemInstruction');
  if (kind === 'generic') return i18n.t('message.queue.systemInstruction');
  return visibleText;
}

function idTextField(item: unknown): { idText?: string } {
  const idText = sourceIdText(item);
  return idText ? { idText } : {};
}

export function pendingTaskLetterOrigin(
  item: Partial<Pick<QueuedRemoteMessage, 'origin'>> & { sourcePlugin?: unknown },
): MobilePendingTaskLetter | undefined {
  const origin = readRecord(item.origin);
  if (origin?.kind !== 'session') return undefined;
  if (readMessageSourceGroupRequest(origin) || readMessageSourceGroupThread(origin)) return undefined;
  if (readMessageSourcePlugin(item)) return undefined;
  if (origin.pluginReply) return undefined;
  const senderSessionId = readNonEmptyString(origin.senderSessionId);
  const senderBotName = readNonEmptyString(origin.senderBotId)
    ? readNonEmptyString(origin.senderBotName) ?? readNonEmptyString(origin.senderBotId)
    : undefined;
  const senderMessageClientId = sanitizeSourceMessageClientId(origin.senderMessageClientId);
  return {
    ...(senderSessionId ? { senderSessionId } : {}),
    senderTitle: senderBotName ?? readNonEmptyString(origin.senderSessionTitle) ?? null,
    ...(senderMessageClientId ? { senderMessageClientId } : {}),
  };
}

export function pendingSendSource(
  item: Partial<Pick<QueuedRemoteMessage, 'origin' | 'persistedContent'>> & { sourcePlugin?: unknown },
): MobilePendingSendSource | null {
  const origin = readRecord(item.origin);
  if (isHookSchedulerOrigin(origin)) return null;
  if (origin?.kind === 'scheduler') {
    const scheduleId = readNonEmptyString(origin.scheduleId);
    const scheduleName = scheduleId ? sanitizeSourceName(origin.scheduleName) : undefined;
    return {
      kind: 'automation',
      label: automationOriginLabel({ scheduleName }),
      ...idTextField(item),
    };
  }
  const plugin = origin?.kind === 'orca' ? undefined : readMessageSourcePlugin(item);
  if (plugin) {
    return {
      kind: 'plugin',
      label: sourcePluginLabel(plugin),
      ...idTextField(item),
    };
  }
  if (origin?.kind === 'session') {
    const senderBotName = readNonEmptyString(origin.senderBotId)
      ? sanitizeSourceName(origin.senderBotName) ?? sanitizeSourceName(origin.senderBotId)
      : undefined;
    const senderSessionTitle = sanitizeSourceName(origin.senderSessionTitle);
    return {
      kind: senderBotName ? 'teammate' : 'session',
      label: sessionOriginLabel({ senderBotName, senderSessionTitle }),
      ...idTextField(item),
    };
  }
  if (origin?.kind === 'orca') {
    const senderLabel = readNonEmptyString(origin.senderLabel);
    const direction = readOrcaPersistedSource(item.persistedContent)
      ?? (senderLabel?.toLowerCase() === 'lead' ? 'lead' : 'worker');
    return { kind: 'orca', label: orcaMessageTitle(direction, senderLabel, orcaAutoBridgeBatchCount(origin)) };
  }
  return null;
}

function buildPendingSentInlineTokens(input: {
  text: string;
  quotesEncoded?: boolean;
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
}): SentInlineToken[] {
  const quoteSegments = input.quotesEncoded === true && input.text
    ? parseChatQuoteSegments(input.text)
    : [];
  const visibleText = input.quotesEncoded === true
    ? stripChatQuoteMarkerLines(input.text)
    : input.text;
  if (syntheticTriggerKind(visibleText)) return [];
  const segments = quoteSegments.length > 0
    ? quoteSegments
    : input.text ? [{ kind: 'text' as const, text: input.text }] : [];
  return buildVisibleSentInlineTokens(
    input.text,
    segments,
    input.pastedTextRanges,
    input.slashCommandRanges,
  );
}

function queuedAttachmentThumbs(
  item: Pick<QueuedRemoteMessage, 'clientId' | 'files'>,
  previewByOssRef?: ReadonlyMap<string, string>,
  getImagePreview?: GetSentMessageImagePreview,
): { thumbs: MobileOutboxThumb[]; fileCount: number } {
  const thumbs: MobileOutboxThumb[] = [];
  let fileCount = 0;
  (item.files ?? []).forEach((file) => {
    if (file.category !== 'image') {
      fileCount += 1;
      return;
    }
    const ossRef = file.url ?? file.path;
    const preview = getImagePreview?.(item.clientId, thumbs.length, file.name, file.id);
    thumbs.push({
      key: preview?.galleryImageKey ?? sentImageGalleryKey(item.clientId, file.id),
      uri: preview?.uri ?? ((ossRef && previewByOssRef?.get(ossRef)) || null),
      ...(preview ? { previewRef: preview.sourceRef } : {}),
      ossRef,
      uploading: false,
    });
  });
  return { thumbs, fileCount };
}

export interface BuildPendingSendItemsInput {
  queue: readonly QueuedRemoteMessage[];
  settling: readonly QueuedRemoteMessage[];
  unsent?: readonly UnsentInput<QueuedRemoteMessage>[];
  outbox: readonly MobileOutboxDisplayItem[];
  hiddenClientIds: ReadonlySet<string>;
  sendingClientIds: ReadonlySet<string>;
  confirmedQueueClientIds?: ReadonlySet<string>;
  editingClientId: string | null;
  steeringClientIds: ReadonlySet<string>;
  presentationByClientId: ReadonlyMap<string, {
    actions: MobilePendingSendActions;
    hint: string | null;
    holdAction?: MobilePendingSendHoldAction | null;
  }>;
  previewByOssRef?: ReadonlyMap<string, string>;
  getImagePreview?: GetSentMessageImagePreview;
  outboxWaitingFor?: Exclude<MobilePendingSendWaitingFor, 'previous'> | null;
  projection?: Pick<InputProjection, 'error' | 'recovery' | 'pendingQueue' | 'queueHoldPerMessage'>;
}

export type MobilePendingSendWaitingFor = 'network' | 'computer' | 'previous';

const INVISIBLE_NAME_CHARACTERS = /[\u0080-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]/gu;

function visibleNameKey(value: string | undefined): string | undefined {
  return sanitizeSourceName(value?.replace(INVISIBLE_NAME_CHARACTERS, ''));
}

function queuedSharedAuthorName(item: QueuedRemoteMessage): string | undefined {
  const rawName = sharedTaskAuthorName(item);
  const key = visibleNameKey(rawName);
  if (!key || key === visibleNameKey(sharedTaskAuthorAccountId(item))
    || key === visibleNameKey(sharedTaskAuthorMemberId(item))) return undefined;
  return sanitizeSourceName(rawName);
}

export function buildPendingSendItems(input: BuildPendingSendItemsInput): MobilePendingSendItem[] {
  const items: MobilePendingSendItem[] = [];
  const seen = new Set<string>();
  const workdirBlockedClientId = input.projection ? workdirBlockedQueueHeadClientId(input.projection) : null;
  const acceptedIds = new Set(input.outbox.filter((item) => item.deliveryAccepted
    && !item.failed && !item.historyConfirmation).map((item) => item.clientId));
  const outboxByClientId = new Map(input.outbox.map((item) => [item.clientId, item]));

  const pushQueued = (item: QueuedRemoteMessage, phase: MobilePendingSendPhase, queueIndex: number | null,
    unsent?: UnsentInput<QueuedRemoteMessage>) => {
    const outboxMatch = outboxByClientId.get(item.clientId);
    if ((!unsent && (outboxMatch?.historyConfirmation || outboxMatch?.failed)) || isHiddenPendingQueueClientId(item.clientId)
      || seen.has(item.clientId) || input.hiddenClientIds.has(item.clientId)) return;
    seen.add(item.clientId);
    const sharedAuthorName = queuedSharedAuthorName(item);
    const attachments = queuedAttachmentThumbs(item, input.previewByOssRef, input.getImagePreview);
    const presentation = queueIndex === null
      ? null
      : input.presentationByClientId.get(item.clientId) ?? null;
    const agentText = pendingSendAgentText(item);
    const synthetic = pendingSendSyntheticKind(item, agentText) !== null;
    const replyQuote = item.persistedContent ? queuedMessageReplyQuote({ persistedContent: item.persistedContent }) : undefined;
    const taskLetter = pendingTaskLetterOrigin(item);
    const resolvedPhase = acceptedIds.has(item.clientId) && !input.steeringClientIds.has(item.clientId) && (phase === 'sending' || phase === 'settling') ? 'accepted' : phase;
    const carryAnchor = !unsent && outboxMatch !== undefined
      && (resolvedPhase === 'accepted' || resolvedPhase === 'settling' || Boolean(outboxMatch.historyAnchor));
    items.push({
      type: 'pending_send',
      key: pendingSendItemKey(item.clientId),
      clientId: item.clientId,
      text: pendingSendBubbleText(item),
      sentInlineTokens: synthetic ? [] : buildPendingSentInlineTokens({
        text: agentText,
        quotesEncoded: item.chatMessage.quotesEncoded,
        pastedTextRanges: item.chatMessage.pastedTextRanges,
        slashCommandRanges: item.chatMessage.slashCommandRanges,
      }),
      phase: resolvedPhase,
      ...(unsent ? { unsentGeneration: unsent.generation, sentAt: unsent.receivedAt } : {}),
      ...(carryAnchor && outboxMatch.historyAnchor ? { historyAnchor: outboxMatch.historyAnchor } : {}),
      ...(carryAnchor && outboxMatch.timelineAnchor ? { timelineAnchor: outboxMatch.timelineAnchor } : {}),
      ...(carryAnchor && (outboxMatch.historyAnchor || outboxMatch.timelineAnchor)
        ? { dispatchedOutbox: true as const } : {}),
      ...(phase === 'queued' && item.waitingForRemoteAccount === true ? { waitingForRemoteAccount: true as const } : {}),
      ...(phase === 'queued' && item.held === true ? { held: true as const } : {}),
      ...(phase === 'queued' && item.held !== true && item.waitingForRemoteAccount !== true
        && item.clientId === workdirBlockedClientId ? { workdirMissing: true as const } : {}),
      ...(phase === 'queued' && presentation?.holdAction ? { holdAction: presentation.holdAction } : {}),
      queueIndex,
      thumbs: attachments.thumbs,
      fileCount: attachments.fileCount,
      fileNames: (item.files ?? []).filter((file) => file.category !== 'image').map((file) => file.name),
      attachmentCount: attachments.thumbs.length + attachments.fileCount,
      uploadedCount: attachments.thumbs.length + attachments.fileCount,
      errorText: null,
      actions: presentation?.actions ?? null,
      hint: presentation?.hint ?? null,
      source: pendingSendSource(item),
      ...(taskLetter ? { taskLetter } : {}),
      ...(readMessageSourceDevice(item) ? { sourceDevice: readMessageSourceDevice(item) } : {}),
      ...(sharedAuthorName ? { sharedAuthorName } : {}),
      ...(replyQuote ? { replyQuote } : {}),
    });
  };

  const queueClientIds = new Set(input.queue.map((item) => item.clientId));
  const settlingClientIds = new Set(input.settling.map((item) => item.clientId));
  const unsentClientIds = new Set((input.unsent ?? []).map(({ item }) => item.clientId));

  const pushOutbox = (item: MobileOutboxDisplayItem) => {
    if (isHiddenPendingQueueClientId(item.clientId) || seen.has(item.clientId)
      || (input.hiddenClientIds.has(item.clientId) && !item.historyConfirmation)) return;
    seen.add(item.clientId);
    const uploadsPending = item.attachmentCount > 0 && item.uploadedCount < item.attachmentCount;
    const waitingFor = !item.savingLocally && !item.failed && !item.dispatching && !item.deliveryAccepted
      ? item.waitingForPrevious ? 'previous' : input.outboxWaitingFor ?? null
      : null;
    const dispatchedOutbox = Boolean(
      item.deliveryAccepted
      || item.historyAnchor
      || item.historyConfirmation
      || (item.dispatching && !item.failed),
    );
    items.push({
      type: 'pending_send',
      key: pendingSendItemKey(item.clientId),
      clientId: item.clientId,
      text: item.quotesEncoded ? stripChatQuoteMarkerLines(item.text) : item.text,
      sentInlineTokens: buildPendingSentInlineTokens(item),
      phase: item.historyConfirmation || item.failed ? 'failed'
        : item.savingLocally ? 'saving' : item.deliveryAccepted ? 'accepted' : waitingFor ? 'waiting' : uploadsPending ? 'uploading' : 'sending',
      ...(item.historyConfirmation ? { historyConfirmation: item.historyConfirmation } : {}),
      ...(item.historyAnchor ? { historyAnchor: item.historyAnchor } : {}),
      ...(item.timelineAnchor ? { timelineAnchor: item.timelineAnchor } : {}),
      ...(dispatchedOutbox && (item.historyAnchor || item.timelineAnchor)
        ? { dispatchedOutbox: true as const } : {}),
      ...(waitingFor ? { waitingFor } : {}),
      ...(item.sentAt !== undefined ? { sentAt: item.sentAt } : {}),
      queueIndex: null,
      thumbs: waitingFor ? item.thumbnails.map((thumb) => ({ ...thumb, uploading: false })) : item.thumbnails,
      fileCount: item.fileCount,
      fileNames: item.fileNames,
      attachmentCount: item.attachmentCount,
      uploadedCount: item.uploadedCount,
      ...(item.uploadKey ? { uploadKey: item.uploadKey } : {}),
      errorText: item.errorText,
      ...(item.maintenanceDraft && { maintenanceDraft: item.maintenanceDraft }),
      ...(item.hideFailureNotice ? { hideFailureNotice: true } : {}),
      canCancel: item.historyConfirmation ? false : item.canCancel,
      pendingDelivery: item.pendingDelivery,
      actions: null,
      hint: null,
      source: null,
      ...(item.replyQuote ? { replyQuote: item.replyQuote } : {}),
    });
  };

  for (const entry of input.unsent ?? []) pushQueued(entry.item, 'failed', null, entry);
  const firstProjectedOutboxIndex = input.outbox.findIndex(
    (item) => queueClientIds.has(item.clientId) || settlingClientIds.has(item.clientId),
  );
  const earliestProjectedMs = [...input.settling, ...input.queue].reduce((earliest, item) => {
    const ms = Date.parse(item.chatMessage?.createdAt ?? '');
    return Number.isFinite(ms) && ms < earliest ? ms : earliest;
  }, Number.POSITIVE_INFINITY);
  input.outbox.forEach((item, index) => {
    if (
      !item.deliveryAccepted
      || item.failed
      || item.historyConfirmation
      || queueClientIds.has(item.clientId)
      || settlingClientIds.has(item.clientId)
      || unsentClientIds.has(item.clientId)
    ) {
      return;
    }
    const confirmedEarlier = firstProjectedOutboxIndex !== -1
      ? index < firstProjectedOutboxIndex
      : (input.settling.length === 0 && input.queue.length === 0)
        || (item.sentAt !== undefined
          && Number.isFinite(earliestProjectedMs)
          && item.sentAt < earliestProjectedMs);
    if (confirmedEarlier) pushOutbox(item);
  });
  for (const item of input.settling) {
    if (input.queue.some((queued) => queued.clientId === item.clientId)) continue;
    pushQueued(item, 'settling', null);
  }
  let visibleQueueIndex = 0;
  input.queue.forEach((item) => {
    if (isHiddenPendingQueueClientId(item.clientId)) return;
    visibleQueueIndex += 1;
    const phase: MobilePendingSendPhase = input.editingClientId === item.clientId
      ? 'editing'
      : input.steeringClientIds.has(item.clientId)
        || (input.sendingClientIds.has(item.clientId) && !input.confirmedQueueClientIds?.has(item.clientId))
        ? 'sending'
        : 'queued';
    pushQueued(item, phase, visibleQueueIndex);
  });
  for (const item of input.outbox) pushOutbox(item);
  return items;
}

export function pendingSendSpins(phase: MobilePendingSendPhase): boolean {
  return phase === 'saving' || phase === 'sending' || phase === 'settling' || phase === 'uploading';
}

export function pendingSendPreparationKey(
  items: readonly Pick<MobilePendingSendItem, 'phase'>[],
  status: {
    turnRunning: boolean;
    runStatus: Pick<RemoteSessionRunStatus, 'runtimeTurnRunning' | 'sideTaskRunning'>;
    activityPhase?: string | null;
    replyStreaming: boolean;
    blocked: boolean;
  },
): 'session.screen.preparing' | null {
  if (status.turnRunning || status.runStatus.runtimeTurnRunning
    || status.replyStreaming || status.runStatus.sideTaskRunning || status.blocked
    || status.activityPhase === 'needs-interaction') return null;
  return items.some(item => item.phase === 'accepted') ? 'session.screen.preparing' : null;
}
