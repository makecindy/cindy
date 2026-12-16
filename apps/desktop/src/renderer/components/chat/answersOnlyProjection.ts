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
  // Visibility of a reply stamped on an input id: personal inputs are visible,
  // machine letters are not. A machine-injected steer/continuation inside an
  // ongoing personal turn inherits visibility so the user's final reply
  // stamped on that injected id still survives.
  const visibleByInput = new Map<string, 'personal' | 'inherited' | 'hidden'>();
  // Whether a reply stamped on an input id is a machine-turn receipt. Turn
  // heads decide; steers (human or injected) never re-head a turn. Receipts of
  // machine turns stay hidden unless a human steered that turn.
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
      } else if ((item.type === 'generated_files' || item.type === 'tool_media') && personalTurn) {
        // Finished deliverables of a personal turn are part of the answer, not work in progress.
        result.push(item);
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
          turnIsMachine = !personal;
          visibleByInput.set(message.clientId, personal ? 'personal' : 'hidden');
          receiptByInput.set(message.clientId, turnIsMachine);
        } else {
          if (personal) {
            humanSteered = true;
            fallback = undefined;
            personalTurn = true;
          }
          // An injected machine steer inside a personal turn inherits the turn,
          // but weakly: only final answers stamped on it count as the user's
          // reply, ordinary receipts of the machine letter stay hidden.
          visibleByInput.set(message.clientId, personal ? 'personal' : personalTurn ? 'inherited' : 'hidden');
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
      // Machine-turn noise is hidden, except a final answer may still surface as
      // the fallback once a human steered that turn.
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
    if (message.systemCardType && message.systemCardType !== 'mcp-app') continue;
    if (inherited && message.assistantPhase !== 'final_answer') continue;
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
        // Same personal-turn inheritance as the minimal tier: only steers and
        // continuations inherit an ongoing turn; a machine turn head always
        // starts hidden regardless of what came before it.
        const steerLike = message.delivery === 'steer' || message.isContinuationTrigger === true;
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
      // Machine turns live inside their work rows; drop the receipt bubbles.
      continue;
    }
    result.push(item);
  }
  void isSessionStreaming;
  return result;
}
