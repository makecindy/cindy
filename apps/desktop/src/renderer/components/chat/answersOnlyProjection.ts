import {
  BOT_AUTHORIZATION_RESUME_CLIENT_ID_PREFIX,
  INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
  isRemoteExecBackgroundWakeupClientId,
} from '@cindy/maker-shared/synthetic-trigger';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { MessageRenderItem, RenderItem } from './messageWorkGroups';

const MINIMAL_ALLOWED_SYSTEM_CARDS = new Set<NonNullable<ChatMessage['systemCardType']>>([
  'mcp-app',
  'help',
  'cost',
  'context',
  'pwd',
  'status',
  'compact',
  'cmd',
]);

function isPersonalInput(message: ChatMessage): boolean {
  if (message.automationOrigin || message.sourcePlugin || message.sourceGroup || message.isSyntheticTrigger) {
    return false;
  }
  if (message.hookSource?.origin?.sender?.isOwner === false) return false;
  if (message.systemCardType && message.systemCardType !== 'voice-call-task') return false;
  return true;
}

function isTurnContinuation(message: ChatMessage): boolean {
  return message.isContinuationTrigger === true
    || message.clientId.startsWith(BOT_AUTHORIZATION_RESUME_CLIENT_ID_PREFIX)
    || message.clientId.startsWith(INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX)
    || isRemoteExecBackgroundWakeupClientId(message.clientId);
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
  const visibleByInput = new Map<string, 'personal' | 'inherited' | 'hidden'>();
  const receiptByInput = new Map<string, boolean>();
  let turnIsMachine = false;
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
      } else if ((item.type === 'generated_files' || item.type === 'tool_media' || item.type === 'ghost_card') && personalTurn) {
        result.push(item);
      }
      continue;
    }
    const message = item.message;
    if (message.role === 'user') {
      const personal = isPersonalInput(message);
      if (!item.pending) {
        const continuation = isTurnContinuation(message);
        if (message.delivery !== 'steer' && !continuation) {
          finishTurn();
          turnHead = message.clientId;
          humanSteered = false;
          personalTurn = personal;
          turnIsMachine = !personal;
          visibleByInput.set(message.clientId, personal ? 'personal' : 'hidden');
          receiptByInput.set(message.clientId, turnIsMachine);
        } else {
          if (personal) {
            humanSteered = true;
            fallback = undefined;
            personalTurn = true;
          }
          visibleByInput.set(
            message.clientId,
            personal || (continuation && personalTurn) ? 'personal' : personalTurn ? 'inherited' : 'hidden',
          );
          receiptByInput.set(message.clientId, turnIsMachine);
        }
      }
      if (personal || message.blockedByGhost || message.askUserStatus === 'pending') result.push(item);
      continue;
    }
    if (message.role === 'ask_user' || message.role === 'plan_review' ||
      message.systemCardType === 'bot-authorization' || message.actionRequired) {
      result.push(item);
      continue;
    }
    const inputVisibility = message.replyToClientId
      ? visibleByInput.get(message.replyToClientId) ?? (personalTurn ? 'personal' : 'hidden')
      : personalTurn ? 'personal' : 'hidden';
    const visible = inputVisibility !== 'hidden';
    const inherited = inputVisibility === 'inherited';
    const receipt = message.replyToClientId
      ? receiptByInput.get(message.replyToClientId) ?? turnIsMachine
      : turnIsMachine;
    if (message.botPrivateReply || message.parentToolUseId) continue;
    if (!visible || (receipt && !humanSteered)) {
      if (humanSteered && message.replyToClientId === turnHead && message.role === 'assistant' &&
        message.assistantPhase === 'final_answer' && !message.systemCardType && !message.failedSamplingAttempt) {
        fallback = { item, index: result.length };
      }
      continue;
    }
    if (message.role === 'error') {
      if (inherited) continue;
      fallback = undefined;
      result.push(item);
      continue;
    }
    if (message.role !== 'assistant' || message.failedSamplingAttempt ||
      message.assistantPhase === 'commentary') continue;
    if (message.systemCardType && !MINIMAL_ALLOWED_SYSTEM_CARDS.has(message.systemCardType)) continue;
    if (inherited && message.assistantPhase !== 'final_answer') continue;
    if (message.assistantPhase === 'final_answer' || message.turnCompleted || message.explicitDelivery ||
      (message.systemCardType && MINIMAL_ALLOWED_SYSTEM_CARDS.has(message.systemCardType))) {
      fallback = undefined;
      result.push(answerRow(item));
    } else if (!message.isStreaming && message.turnCompleted !== false) {
      fallback = { item, index: result.length };
    }
  }
  if (!isSessionStreaming) finishTurn();
  return result;
}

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
        const steerLike = message.delivery === 'steer' || isTurnContinuation(message);
        personalByInput.set(message.clientId,
          personal || (steerLike && personalTurn));
        if (!steerLike) personalTurn = personal;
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
      continue;
    }
    result.push(item);
  }
  void isSessionStreaming;
  return result;
}

export function projectDensityTimeline(
  items: RenderItem[],
  displayDensity: 'standard' | 'detailed',
  isSessionStreaming: boolean,
  groupWorkRuns: (items: RenderItem[]) => RenderItem[],
): RenderItem[] {
  const grouped = groupWorkRuns(items);
  return displayDensity === 'standard' ? projectDensityStandard(grouped, isSessionStreaming) : grouped;
}
