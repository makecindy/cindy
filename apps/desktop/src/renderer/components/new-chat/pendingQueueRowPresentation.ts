import { isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import {
  forwardedRequestDisplayText,
  isBackgroundCommandSchedulerOrigin,
  isHookSchedulerOrigin,
} from '@cindy/maker-shared/message-source';
import i18n from '@/i18n';
import { isOrcaAutoBridgeBatch } from '@/lib/messageAutomationOrigin';
import { isHiddenPendingQueueClientId, queueItemVisibleSource, queueItemVisibleText } from '@cindy/maker-shared/queue';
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
  // 后台命令完成回注(`bgcmd:<runId>`)同理:宿主回调且正文自述,不出自动化来源行。
  const isBgcmdOrigin = isBackgroundCommandSchedulerOrigin(origin);
  const isScheduler = origin?.kind === 'scheduler' && !isHookOrigin && !isBgcmdOrigin;
  // 插件优先(与 messageSourceSenderFromMeta 同序):插件在某任务里派发时同时带来源任务 origin。
  const isPlugin = !isOrca && origin?.kind !== 'scheduler' && Boolean(entry.sourcePlugin?.pluginId);
  const isSession = origin?.kind === 'session' && !isPlugin;
  // Hook 渠道/后台命令条目同属机器投递,不显示来源行但同样不可编辑/插话。
  const isMachineGenerated =
    isOrca || isScheduler || isSession || isPlugin || isHookOrigin || isBgcmdOrigin;
  const isSyntheticTrigger = entry.text.startsWith(UI_ACTION_TRIGGER_PREFIX);
  const isHiddenQueueItem = isHiddenPendingQueueClientId(entry.clientId);
  const isContinueTrigger =
    entry.text === CONTINUE_AFTER_APP_EXIT_PROMPT || entry.text === CONTINUE_AFTER_ERROR_PROMPT;
  // 正文选择与来源标签分开:后台命令回注与自动化心跳一样,text 是发给 Agent 的
  // 原文(含日志尾部与指令),队列面板只显示 persistedContent 摘要。
  const usesMachineVisibleText = isScheduler || isSession || isPlugin || isBgcmdOrigin;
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
      : usesMachineVisibleText
        ? isSession
          ? forwardedRequestDisplayText(queueItemVisibleText(entry))
          : queueItemVisibleText(entry)
        : entry.chatMessage.quotesEncoded === true
          ? stripChatQuoteMarkerLines(entry.text)
          : isAsyncQuestionReplyClientId(entry.clientId)
            ? queueItemVisibleText(entry)
            : entry.text,
    rangedSourceText:
      usesMachineVisibleText
        ? (() => {
            const source = queueItemVisibleSource(entry);
            return source.replaceRanges ? source.text : null;
          })()
        : null,
    canEdit: canEditQueuedMessage(entry),
    canSteer: !isPendingEnqueue && (isOrca || isSession || !isMachineGenerated) && !isSyntheticTrigger && !isHiddenQueueItem,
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
