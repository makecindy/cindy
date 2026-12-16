import type { ChatMessage } from '@/lib/makerChatStore';
import type { MessageRenderItem, RenderItem } from './messageWorkGroups';

function isPersonalInput(message: ChatMessage): boolean {
  return !message.automationOrigin && !message.hookSource && !message.sourcePlugin &&
    !message.sourceGroup && !message.isSyntheticTrigger && !message.systemCardType;
}

function answerRow(item: MessageRenderItem): MessageRenderItem {
  const { message } = item;
  if (!message.botStartedTasks && !message.botTaskResults && !message.botLearning && !message.memoryReads) return item;
  return {
    ...item,
    message: {
      ...message,
      botStartedTasks: undefined,
      botTaskResults: undefined,
      botLearning: undefined,
      memoryReads: undefined,
    },
  };
}

export function projectAnswersOnly(items: readonly RenderItem[], isSessionStreaming: boolean): RenderItem[] {
  const result: RenderItem[] = [];
  const personalByInput = new Map<string, boolean>();
  let personalTurn = true;
  let turnHead: string | undefined;
  let humanSteered = false;
  let fallback: { item: MessageRenderItem; index: number } | undefined;
  const finishTurn = () => {
    if (fallback) result.splice(fallback.index, 0, answerRow(fallback.item));
    fallback = undefined;
  };

  for (const item of items) {
    if (item.type !== 'message') {
      if (item.type === 'bot_started_tasks' && item.replyAccess?.length) {
        result.push({ ...item, tasks: [] });
      }
      continue;
    }
    const message = item.message;
    if (message.role === 'user') {
      const personal = isPersonalInput(message);
      if (!item.pending) {
        if (message.delivery !== 'steer' && !message.isContinuationTrigger) {
          finishTurn();
          turnHead = message.clientId;
          humanSteered = false;
          personalTurn = personal;
        } else if (personal) {
          humanSteered = true;
          fallback = undefined;
          personalTurn = true;
        }
        personalByInput.set(message.clientId, personal || (message.isContinuationTrigger === true && personalTurn));
      }
      if (personal || message.blockedByGhost || message.askUserStatus === 'pending') result.push(item);
      continue;
    }
    if (message.role === 'ask_user' || message.role === 'plan_review' ||
      message.systemCardType === 'bot-authorization' || message.actionRequired) {
      result.push(item);
      continue;
    }
    const personal = message.replyToClientId
      ? personalByInput.get(message.replyToClientId) ?? personalTurn
      : personalTurn;
    if (message.botPrivateReply || message.parentToolUseId) continue;
    if (!personal) {
      if (humanSteered && message.replyToClientId === turnHead && message.role === 'assistant' &&
        message.assistantPhase === 'final_answer' && !message.systemCardType && !message.failedSamplingAttempt) {
        fallback = { item, index: result.length };
      }
      continue;
    }
    if (message.role === 'error') {
      fallback = undefined;
      result.push(item);
      continue;
    }
    if (message.role !== 'assistant' || message.systemCardType || message.failedSamplingAttempt ||
      message.assistantPhase === 'commentary') continue;
    if (message.assistantPhase === 'final_answer' || message.turnCompleted || message.explicitDelivery) {
      fallback = undefined;
      result.push(answerRow(item));
    } else if (!message.isStreaming && message.turnCompleted !== false) {
      fallback = { item, index: result.length };
    }
  }
  if (!isSessionStreaming) finishTurn();
  return result;
}

/**
 * Standard density: tasks fold into their collapsible work-group status rows.
 * Internal (machine) letters and their receipts are hidden, but unlike the
 * minimal tier the work rows stay visible so progress remains glanceable and
 * expandable. Personal messages, confirmations and risk prompts are untouched.
 */
export function projectDensityStandard(items: readonly RenderItem[], isSessionStreaming: boolean): RenderItem[] {
  const result: RenderItem[] = [];
  const personalByInput = new Map<string, boolean>();
  let personalTurn = true;

  for (const item of items) {
    if (item.type !== 'message') {
      result.push(item);
      continue;
    }
    const message = item.message;
    if (message.role === 'user') {
      const personal = isPersonalInput(message);
      if (!item.pending) {
        personalByInput.set(message.clientId, personal || (message.isContinuationTrigger === true && personalTurn));
        if (message.delivery !== 'steer' && !message.isContinuationTrigger) personalTurn = personal;
        else if (personal) personalTurn = true;
      }
      if (personal || message.blockedByGhost || message.askUserStatus === 'pending') result.push(item);
      continue;
    }
    if (message.role === 'ask_user' || message.role === 'plan_review' ||
      message.systemCardType === 'bot-authorization' || message.actionRequired) {
      result.push(item);
      continue;
    }
    const personal = message.replyToClientId
      ? personalByInput.get(message.replyToClientId) ?? personalTurn
      : personalTurn;
    if (!personal) {
      // Machine turns live inside their work rows; drop the receipt bubbles.
      continue;
    }
    result.push(item);
  }
  void isSessionStreaming;
  return result;
}
