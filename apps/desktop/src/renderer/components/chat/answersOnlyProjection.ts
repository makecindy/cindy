import {
  BOT_AUTHORIZATION_RESUME_CLIENT_ID_PREFIX,
  INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
  REVIEW_FOLLOW_UP_CLIENT_ID_PREFIX,
  isRemoteExecBackgroundWakeupClientId,
} from '@cindy/maker-shared/synthetic-trigger';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { liftRepliesFromWorkGroup } from '@/features/bots/botConversationPresentation';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { NavRailEntry, NavRailEntrySender } from '../../../shared/messageNavIndex';
import {
  isCompletedAssistantMessage,
  type MessageRenderItem,
  type RenderItem,
  type WorkGroupChildItem,
} from './messageWorkGroups';

const MINIMAL_ALLOWED_SYSTEM_CARDS = new Set<NonNullable<ChatMessage['systemCardType']>>([
  'mcp-app',
  'help',
  'cost',
  'context',
  'pwd',
  'status',
  'compact',
  'cmd',
  'review',
]);

function isOwnerPluginRelay(message: ChatMessage): boolean {
  return message.sourcePlugin?.relay?.sender.isOwner === true;
}

function isPersonalInput(message: ChatMessage): boolean {
  if (message.isGhostAgentUserAction === true) return true;
  if (message.automationOrigin || message.sourceGroup || message.isSyntheticTrigger) return false;
  if (message.sourcePlugin && !isOwnerPluginRelay(message)) return false;
  if (message.hookSource?.origin?.sender?.isOwner === false) return false;
  if (message.systemCardType && message.systemCardType !== 'voice-call-task') return false;
  return true;
}

function isExplicitLocalResultCard(message: ChatMessage): boolean {
  return message.isLocalSystemCard === true
    && message.systemCardType !== undefined
    && MINIMAL_ALLOWED_SYSTEM_CARDS.has(message.systemCardType);
}

function isActionableLearnCard(message: ChatMessage): boolean {
  return message.systemCardType === 'learn'
    && message.systemCardData?.status === 'awaiting-review';
}

const MCP_APP_MESSAGE_CLIENT_ID_PREFIX = 'mcp-app-message:';
const TASK_MOVE_CONTINUE_CLIENT_ID_PREFIX = 'task-move-continue:';

function isMcpAppSubmission(message: ChatMessage): boolean {
  return message.clientId.startsWith(MCP_APP_MESSAGE_CLIENT_ID_PREFIX)
    || message.sourcePlugin?.pluginId.startsWith('mcp-app:') === true;
}

function isTurnContinuation(message: ChatMessage): boolean {
  return message.isContinuationTrigger === true
    || message.clientId.startsWith(BOT_AUTHORIZATION_RESUME_CLIENT_ID_PREFIX)
    || message.clientId.startsWith(TASK_MOVE_CONTINUE_CLIENT_ID_PREFIX)
    || message.clientId.startsWith(REVIEW_FOLLOW_UP_CLIENT_ID_PREFIX)
    || message.clientId.startsWith(INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX)
    || isRemoteExecBackgroundWakeupClientId(message.clientId)
    || isAnsweredAsyncQuestionClientId(message.clientId)
    || isMcpAppSubmission(message);
}

function flattenWorkGroups(items: readonly RenderItem[]): RenderItem[] {
  const result: RenderItem[] = [];
  for (const item of items) {
    if (item.type === 'work_group') result.push(...flattenWorkGroups(item.children));
    else result.push(item);
  }
  return result;
}

function isLiftedReply(message: ChatMessage): boolean {
  if (message.role !== 'assistant' || message.systemCardType || message.failedSamplingAttempt) return false;
  if (!message.content.trim()) return false;
  if (message.assistantPhase === 'commentary' && !message.explicitDelivery && !hasRichAnswer(message.content)) return false;
  return isCompletedAssistantMessage(message)
    || message.assistantPhase === 'final_answer'
    || message.explicitDelivery === true
    || Boolean(message.sourceGroup)
    || hasRichAnswer(message.content);
}

function liftWorkGroupReplies(items: readonly RenderItem[]): RenderItem[] {
  return items.flatMap((item) => {
    if (item.type !== 'work_group') return [item];
    const children = item.children.flatMap((child) =>
      child.type === 'work_group' ? liftWorkGroupReplies([child]) as WorkGroupChildItem[] : [child]);
    const group = children.length === item.children.length
      && children.every((child, index) => child === item.children[index])
      ? item
      : { ...item, children };
    return liftRepliesFromWorkGroup(group, isLiftedReply);
  });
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
  let fallback: { items: MessageRenderItem[]; index: number } | undefined;
  let inheritedFinals: { items: MessageRenderItem[]; index: number } | undefined;
  let answerRunOpen = false;
  const finishTurn = () => {
    let fallbackIndex = fallback?.index;
    if (inheritedFinals) {
      result.splice(inheritedFinals.index, 0, ...inheritedFinals.items.map(answerRow));
      if (fallbackIndex !== undefined && inheritedFinals.index <= fallbackIndex) {
        fallbackIndex += inheritedFinals.items.length;
      }
      inheritedFinals = undefined;
    }
    if (fallback && fallbackIndex !== undefined) {
      const last = fallback.items[fallback.items.length - 1]!;
      result.splice(fallbackIndex, 0, answerRow(last));
    }
    fallback = undefined;
    answerRunOpen = false;
  };

  for (const item of flattenWorkGroups(items)) {
    if (item.type !== 'message') {
      answerRunOpen = false;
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
      if ((personal && !message.isSyntheticTrigger) || message.blockedByGhost
        || message.askUserStatus === 'pending'
        || message.pendingQueueRetained === true) result.push(item);
      answerRunOpen = false;
      continue;
    }
    if (message.role === 'ask_user' || message.role === 'plan_review' ||
      message.systemCardType === 'bot-authorization' || message.actionRequired
      || isActionableLearnCard(message)) {
      answerRunOpen = false;
      result.push(item);
      continue;
    }
    const groupDelivery = message.role === 'assistant' && Boolean(message.sourceGroup);
    const explicitDelivery = message.role === 'assistant' && message.explicitDelivery === true;
    const personalDelivery = groupDelivery || explicitDelivery;
    const explicitLocalCard = isExplicitLocalResultCard(message);
    const inputVisibility = explicitLocalCard || personalDelivery
      ? 'personal'
      : message.replyToClientId
        ? visibleByInput.get(message.replyToClientId) ?? (personalTurn ? 'personal' : 'hidden')
        : personalTurn ? 'personal' : 'hidden';
    const visible = inputVisibility !== 'hidden';
    const inherited = inputVisibility === 'inherited';
    const receipt = explicitLocalCard || personalDelivery
      ? false
      : message.replyToClientId
        ? receiptByInput.get(message.replyToClientId) ?? turnIsMachine
        : turnIsMachine;
    if (message.botPrivateReply || message.parentToolUseId) {
      answerRunOpen = false;
      continue;
    }
    if (!visible || (receipt && !humanSteered)) {
      answerRunOpen = false;
      if (humanSteered && message.replyToClientId === turnHead && message.role === 'assistant' &&
        message.assistantPhase === 'final_answer' && !message.systemCardType && !message.failedSamplingAttempt) {
        fallback = { items: [item], index: result.length };
      }
      continue;
    }
    if (message.role === 'error') {
      answerRunOpen = false;
      if (inherited) continue;
      fallback = undefined;
      result.push(item);
      continue;
    }
    if (message.role !== 'assistant' || message.failedSamplingAttempt ||
      (message.assistantPhase === 'commentary' && !message.explicitDelivery && !hasRichAnswer(message.content))) {
      answerRunOpen = false;
      continue;
    }
    if (message.systemCardType && !MINIMAL_ALLOWED_SYSTEM_CARDS.has(message.systemCardType)) {
      answerRunOpen = false;
      continue;
    }
    if (inherited && message.assistantPhase !== 'final_answer') {
      if (!message.systemCardType && message.turnCompleted === true) {
        if (inheritedFinals) inheritedFinals.items.push(item);
        else inheritedFinals = { items: [item], index: result.length };
      }
      answerRunOpen = false;
      continue;
    }
    const terminalAnswer = !message.systemCardType && (
      message.assistantPhase === 'final_answer' || message.turnCompleted || message.explicitDelivery
      || groupDelivery
      || (message.assistantPhase === 'commentary' && hasRichAnswer(message.content)));
    const allowedCard = Boolean(message.systemCardType && MINIMAL_ALLOWED_SYSTEM_CARDS.has(message.systemCardType));
    if (terminalAnswer || allowedCard) {
      if (terminalAnswer && !personalDelivery) inheritedFinals = undefined;
      if (fallback && (answerRunOpen || !terminalAnswer)) {
        result.splice(fallback.index, 0, ...fallback.items.map(answerRow));
      }
      fallback = undefined;
      answerRunOpen = false;
      result.push(answerRow(item));
    } else if (!message.isStreaming && message.turnCompleted !== false) {
      if (fallback && answerRunOpen) fallback.items.push(item);
      else fallback = { items: [item], index: result.length };
      answerRunOpen = true;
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
      if ((personal && !message.isSyntheticTrigger) || message.blockedByGhost
        || message.askUserStatus === 'pending'
        || message.pendingQueueRetained === true) result.push(item);
      continue;
    }
    if (message.role === 'ask_user' || message.role === 'plan_review' ||
      message.systemCardType === 'bot-authorization' || message.actionRequired
      || isActionableLearnCard(message)) {
      result.push(item);
      continue;
    }
    const groupDelivery = message.role === 'assistant' && Boolean(message.sourceGroup);
    const explicitDelivery = message.role === 'assistant' && message.explicitDelivery === true;
    const personal = groupDelivery || explicitDelivery || isExplicitLocalResultCard(message) || (message.replyToClientId
      ? personalByInput.get(message.replyToClientId) ?? personalTurn
      : personalTurn);
    if (!personal) {
      continue;
    }
    result.push(item);
  }
  void isSessionStreaming;
  return result;
}

function isStandardDensityPersonalNavSender(sender: NavRailEntrySender): boolean {
  if (sender.automationOrigin) return false;
  if (sender.sourcePlugin && sender.sourcePlugin.relay?.sender.isOwner !== true) return false;
  if (sender.hookSource?.origin?.sender?.isOwner === false) return false;
  return true;
}

export function filterStandardDensityNavRailEntries(
  entries: readonly NavRailEntry[],
  loadedEntryIds: ReadonlySet<string>,
  renderedClientIds: ReadonlySet<string>,
): NavRailEntry[] {
  return entries.filter((entry) =>
    loadedEntryIds.has(entry.id)
      ? renderedClientIds.has(entry.id)
      : isStandardDensityPersonalNavSender(entry.sender),
  );
}

export function collectDensityVisibleClientIds(items: readonly RenderItem[]): Set<string> {
  const ids = new Set<string>();
  const visit = (item: RenderItem): void => {
    if (item.type === 'message') {
      ids.add(item.message.clientId);
      for (const id of item.collapsedClientIds ?? []) ids.add(id);
    } else if (item.type === 'work_group') {
      item.children.forEach(visit);
    }
  };
  for (const item of items) visit(item);
  return ids;
}

export function projectDensityTimeline(
  items: RenderItem[],
  displayDensity: 'standard' | 'detailed',
  isSessionStreaming: boolean,
  groupWorkRuns: (items: RenderItem[]) => RenderItem[],
): RenderItem[] {
  const grouped = groupWorkRuns(items);
  return displayDensity === 'standard'
    ? projectDensityStandard(liftWorkGroupReplies(grouped), isSessionStreaming)
    : grouped;
}
