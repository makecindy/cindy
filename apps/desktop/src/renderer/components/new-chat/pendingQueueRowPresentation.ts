import { isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import { forwardedRequestDisplayText, isHookSchedulerOrigin } from '@cindy/maker-shared/message-source';
import i18n from '@/i18n';
import { isOrcaAutoBridgeBatch } from '@/lib/messageAutomationOrigin';
import {
  buildQueueRowPresentation,
  isHiddenPendingQueueClientId,
  queueItemVisibleSource,
  queueItemVisibleText,
  type QueueRowPresentation,
} from '@cindy/maker-shared/queue';
import { UI_ACTION_TRIGGER_PREFIX, type QueuedMessage } from '@/lib/makerChatStore';
import { stripChatQuoteMarkerLines } from '@/lib/chatQuotes';
import { canEditQueuedMessage } from '../../../shared/agentInputQueue';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '../../../shared/interruptedTurn';

export interface PendingQueueRowPresentation {
  isOrca: boolean;
  isScheduler: boolean;
  isSession: boolean;
  isPlugin: boolean;
  senderLabel: string | null;
  senderBotId: string | null;
  displayText: string;
  rangedSourceText: string | null;
  canEdit: boolean;
  canSteer: boolean;
  isSyntheticTrigger: boolean;
  syntheticKind: 'continue' | 'generic' | null;
}

export function getPendingQueueRowPresentation(entry: QueuedMessage): PendingQueueRowPresentation {
  const origin = entry.origin;
  const isOrca = origin?.kind === 'orca';
  const isHookOrigin = isHookSchedulerOrigin(origin);
  const isScheduler = origin?.kind === 'scheduler' && !isHookOrigin;
  const isPlugin = !isOrca && origin?.kind !== 'scheduler' && Boolean(entry.sourcePlugin?.pluginId);
  const isSession = origin?.kind === 'session' && !isPlugin;
  const isMachineGenerated = isOrca || isScheduler || isSession || isPlugin || isHookOrigin;
  const isSyntheticTrigger = entry.text.startsWith(UI_ACTION_TRIGGER_PREFIX);
  const isHiddenQueueItem = isHiddenPendingQueueClientId(entry.clientId);
  const isContinueTrigger =
    entry.text === CONTINUE_AFTER_APP_EXIT_PROMPT || entry.text === CONTINUE_AFTER_ERROR_PROMPT;
  const isPendingEnqueue = entry.isPendingEnqueue === true;

  return {
    isOrca,
    isScheduler,
    isSession,
    isPlugin,
    senderLabel: isOrcaAutoBridgeBatch(origin)
      ? i18n.getFixedT(i18n.language)('chat.userMessage.orcaFromWorkerBatch', { count: origin.autoBridgeBatchCount })
      : isOrca
      ? origin.senderLabel
      : isScheduler
        ? origin.scheduleName
        : isSession
          ? (origin.senderBotId ? origin.senderBotName?.trim() : undefined) ||
            origin.senderSessionTitle?.trim() ||
            null
          : isPlugin
            ? entry.sourcePlugin?.name?.trim() || null
            : null,
    senderBotId: isSession && origin?.kind === 'session' ? (origin.senderBotId ?? null) : null,
    displayText: isOrca
      ? (origin.displayText ?? entry.text)
      : isScheduler || isSession || isPlugin
        ? (isSession ? forwardedRequestDisplayText(queueItemVisibleText(entry)) : queueItemVisibleText(entry))
        : entry.chatMessage.quotesEncoded === true
          ? stripChatQuoteMarkerLines(entry.text)
          : isAsyncQuestionReplyClientId(entry.clientId)
            ? queueItemVisibleText(entry)
            : entry.text,
    rangedSourceText:
      isScheduler || isSession || isPlugin
        ? (() => {
            const source = queueItemVisibleSource(entry);
            return source.replaceRanges ? source.text : null;
          })()
        : null,
    canEdit: canEditQueuedMessage(entry),
    canSteer: !isPendingEnqueue && entry.steerBlocked !== true && (isOrca || isScheduler || isSession || !isMachineGenerated) && !isSyntheticTrigger && !isHiddenQueueItem,
    isSyntheticTrigger,
    syntheticKind: isSyntheticTrigger ? (isContinueTrigger ? 'continue' : 'generic') : null,
  };
}

export function resolvePendingQueueEditSubmission(
  entry: QueuedMessage,
  visibleText: string,
): string | null {
  return visibleText === getPendingQueueRowPresentation(entry).displayText ? null : visibleText;
}

export interface PendingQueueRowAvailabilityInput {
  entry: QueuedMessage;
  index: number;
  count: number;
  steeringClientIds: readonly string[];
  editLocks: readonly string[];
  interactionLocks: readonly string[];
  readOnly?: boolean;
  readOnlyReason?: string | null;
}

export interface PendingQueueRowAvailabilityResult {
  sending: boolean;
  availability: QueueRowPresentation;
  canEdit: boolean;
}

export function resolvePendingQueueRowAvailability({
  entry,
  index,
  count,
  steeringClientIds,
  editLocks,
  interactionLocks,
  readOnly,
  readOnlyReason,
}: PendingQueueRowAvailabilityInput): PendingQueueRowAvailabilityResult {
  const sending = Boolean(entry.isPendingEnqueue || steeringClientIds.includes(entry.clientId));
  const availability = buildQueueRowPresentation({
    item: entry,
    originalIndex: index,
    queueLength: count,
    busy: sending,
    readOnlyReason: readOnly ? (readOnlyReason ?? 'read-only') : null,
    projection: {
      steeringQueueClientIds: steeringClientIds,
      queueEditLocks: editLocks,
      queueInteractionLocks: interactionLocks,
    },
  });
  return {
    sending,
    availability,
    canEdit: !entry.remoteDelivery && !availability.actions.edit.disabled,
  };
}

export interface EditableQueuedMessageState {
  steeringClientIds: readonly string[];
  editLocks: readonly string[];
  interactionLocks: readonly string[];
  readOnly?: boolean;
  editingClientId?: string | null;
}

export function findLatestEditableQueuedMessage(
  queue: readonly QueuedMessage[],
  state: EditableQueuedMessageState,
): QueuedMessage | null {
  const visibleQueue = queue.filter((entry) => !isHiddenPendingQueueClientId(entry.clientId));
  for (let index = visibleQueue.length - 1; index >= 0; index -= 1) {
    const entry = visibleQueue[index];
    if (!entry || entry.clientId === state.editingClientId) continue;
    const { canEdit } = resolvePendingQueueRowAvailability({
      entry,
      index,
      count: visibleQueue.length,
      steeringClientIds: state.steeringClientIds,
      editLocks: state.editLocks,
      interactionLocks: state.interactionLocks,
      readOnly: state.readOnly,
    });
    if (canEdit) return entry;
  }
  return null;
}
