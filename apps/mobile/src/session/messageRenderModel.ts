import type { DeferredHistoryWork } from '@cindy/maker-shared/message-window';
import {
  buildMessageRenderItems,
  extractTodosFromSourceMessage,
  formatDuration,
  isRunningAgentTaskItem,
  isSteerUserRow,
  type MessageRenderAgentTaskItem,
  type MessageRenderItem,
  type MessageRenderOptions,
  type MessageRenderMessageItem,
  type MessageRenderThinkingItem,
  type MessageRenderTodoCardItem,
  type MessageRenderTodoItem,
  type MessageRenderToolGroupItem,
  type MessageRenderToolMediaItem,
  type MessageRenderWorkChildItem,
  type MessageRenderWorkGroupItem,
} from '@cindy/maker-shared/message-render';
import type { SilentTurnContent } from '@cindy/maker-shared/silent-turn-fold';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import type { AgentTaskStatus, AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import type { MobilePendingSendItem } from '@/session/pendingSendItems';
import type { MobileBotStartedTask } from '@/session/companionStartedTasks';
import { normalizeRemoteMessages, type NormalizedRemoteMessage } from '@/session/messageNormalize';
import type { RemoteMessage } from '@/session/types';
import {
  buildSubagentAwareRenderItems,
  hasSubagentMessages,
} from '@/session/subagentGrouping';

import type { MobileTurnChanges } from '@/session/mobileTurnChanges';

const MAX_VALID_DATE_MS = 8.64e15;
export type MobileTodoItem = MessageRenderTodoItem;
export type MobileMessageItem = MessageRenderMessageItem<NormalizedRemoteMessage> & {
  historyConfirmation?: import('./durableOutbox').OutboxHistoryConfirmation;
};
export type MobileThinkingItem = MessageRenderThinkingItem<NormalizedRemoteMessage>;
export type MobileToolGroupItem = MessageRenderToolGroupItem<NormalizedRemoteMessage>;
export type MobileToolMediaItem = MessageRenderToolMediaItem<NormalizedRemoteMessage>;
export type MobileTodoCardItem = MessageRenderTodoCardItem;
export type MobileAgentTaskItem = MessageRenderAgentTaskItem<NormalizedRemoteMessage>;
export type MobileWorkChildItem = MessageRenderWorkChildItem<NormalizedRemoteMessage>;
export type MobileWorkGroupItem = MessageRenderWorkGroupItem<NormalizedRemoteMessage>;

export interface MobileSubagentGroupItem {
  type: 'subagent_group';
  runAlias?: string;
  sourceClientId?: string;
  deferred?: DeferredHistoryWork;
  key: string;
  header: { description: string | null; subagentType: string | null };
  childItems: MobileMessageRenderItem[];
  summary: string | null;
  status: AgentTaskStatus;
  durationMs?: number;
}

export type MobileSilentTurn = SilentTurnContent<MobileMessageRenderItem>;

export interface MobileSilentTurnsItem {
  type: 'silent_turns';
  key: string;
  turns: MobileSilentTurn[];
  preview: string;
}

export interface MobileForkOriginItem {
  type: 'fork_origin';
  key: string;
  parentSessionId: string;
  forkedAtMessageId: string;
}

export interface MobileHistoryGapItem {
  type: 'history_gap';
  key: string;
  loading: boolean;
}

export interface MobileBotStartedTasksItem {
  type: 'bot_started_tasks';
  key: string;
  tasks: readonly MobileBotStartedTask[];
}

export interface MobileForkOrigin {
  parentSessionId: string;
  forkedAtMessageId: string;
  forkedSessionCreatedAt: string;
}

export type MobileMessageRenderItem =
  | Exclude<MessageRenderItem<NormalizedRemoteMessage>, MessageRenderMessageItem<NormalizedRemoteMessage>>
  | MobileMessageItem
  | MobileSubagentGroupItem
  | MobileForkOriginItem
  | MobileHistoryGapItem
  | MobileBotStartedTasksItem
  | MobileSilentTurnsItem
  | { type: 'turn_changes'; key: string; summary: MobileTurnChanges }
  | MobilePendingSendItem;

export function buildMobileMessageRenderItems(
  messages: readonly RemoteMessage[],
  options: MessageRenderOptions & {
    autoResumePending?: Record<string, unknown> | null;
    retainSyntheticTriggers?: boolean;
    sessionId?: string;
    preserveSourceOrder?: boolean;
    sessionSource?: string | null;
    pendingQuestionIds?: ReadonlySet<string>;
    keepHiddenTurnBoundaries?: boolean;
  } = {},
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>,
): MobileMessageRenderItem[] {
  const normalized = normalizeRemoteMessages(messages, options);
  scopeUnsettledToolsToActiveTail(normalized, options.isSessionStreaming === true);
  markTurnFinalAssistants(normalized, options.isSessionStreaming === true);
  if (options.autoResumePending) {
    const pendingCreatedAtMs = messageCreatedMs(normalized.at(-1));
    normalized.push(...normalizeRemoteMessages([{
      id: 'mobile:auto-resume-pending',
      clientId: 'mobile:auto-resume-pending',
      sessionId: options.sessionId ?? messages[0]?.sessionId ?? '',
      role: 'user',
      content: '',
      toolUseId: null,
      agentMeta: { autoResume: true, autoResumeInfo: { ...options.autoResumePending, live: true } },
      createdAt: pendingCreatedAtMs === null || pendingCreatedAtMs >= MAX_VALID_DATE_MS ? '' : new Date(pendingCreatedAtMs + 1).toISOString(),
    }]));
  }
  collapseConsecutiveAutoResumeCards(normalized);
  const items = hasSubagentMessages(normalized)
    ? buildSubagentAwareRenderItems(normalized, messages, options)
    : buildMessageRenderItems(normalized, options, taskUpdates);
  return options.retainSyntheticTriggers
    ? items
    : items.filter(item => !isHiddenSyntheticTriggerItem(item)
      || (options.keepHiddenTurnBoundaries && isHiddenTurnBoundary(item)));
}

export function countRunningAgentTasks(items: readonly MobileWorkChildItem[]): number {
  return items.reduce((count, item) => count
    + (item.type === 'work_group' ? countRunningAgentTasks(item.children) : isRunningAgentTaskItem(item) ? 1 : 0), 0);
}

export function isHiddenSyntheticTriggerItem(item: MobileMessageRenderItem): boolean {
  return item.type === 'message' && item.message.isSyntheticTrigger === true && !item.message.systemCardType;
}

export function dropSyntheticTriggerItems(items: MobileMessageRenderItem[]): MobileMessageRenderItem[];
export function dropSyntheticTriggerItems(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[];
export function dropSyntheticTriggerItems(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[] {
  return items.some(isHiddenSyntheticTriggerItem) ? items.filter((item) => !isHiddenSyntheticTriggerItem(item)) : items;
}

export function isHiddenTurnBoundary(item: MobileMessageRenderItem): boolean {
  return item.type === 'message' && item.message.kind === 'user' && isHiddenSyntheticTriggerItem(item)
    && !isSteerUserRow(item.message.source) && !isContinuationMessage(item.message.source);
}

function collapseConsecutiveAutoResumeCards(messages: NormalizedRemoteMessage[]): void {
  let hasNewerCard = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.systemCardType === 'auto-resume') {
      if (hasNewerCard) delete message.systemCardType;
      hasNewerCard = true;
    } else if (
      message.systemCardType
      || (message.isSyntheticTrigger !== true && message.kind !== 'thinking'
        && (message.kind === 'tool' || !!message.attachments?.length || /[^\s\p{Cf}\p{Cc}]/u.test(message.body)))
    ) hasNewerCard = false;
  }
}

export function extractTodosFromMessage(message: RemoteMessage): MobileTodoItem[] | null {
  return extractTodosFromSourceMessage(message);
}

function isTurnBoundaryUserMessage(message: NormalizedRemoteMessage): boolean {
  return message.kind === 'user'
    && message.label === 'user'
    && !isSubagentChildMessage(message)
    && !isSteerUserRow(message.source);
}

export function markTurnFinalAssistants(
  normalized: readonly NormalizedRemoteMessage[],
  isSessionStreaming: boolean,
): void {
  const suppressTailFinalAssistant = isSessionStreaming && hasActiveLoadedTail(normalized);
  let lastCandidate: NormalizedRemoteMessage | null = null;
  let sealedCandidates: NormalizedRemoteMessage[] = [];
  for (const message of normalized) {
    if (isTurnBoundaryUserMessage(message)) {
      if (sealedCandidates.length > 0) {
        for (const sealed of sealedCandidates) sealed.isTurnFinalAssistant = true;
      } else if (lastCandidate) {
        lastCandidate.isTurnFinalAssistant = true;
      }
      lastCandidate = null;
      sealedCandidates = [];
      continue;
    }
    if (
      message.kind === 'assistant'
      && message.body.trim().length > 0
      && !isSubagentChildMessage(message)
    ) {
      lastCandidate = message;
      if (message.turnCompleted === true) {
        sealedCandidates.push(message);
      }
    }
  }
  if (!suppressTailFinalAssistant) {
    if (sealedCandidates.length > 0) {
      for (const sealed of sealedCandidates) sealed.isTurnFinalAssistant = true;
    } else if (lastCandidate) {
      lastCandidate.isTurnFinalAssistant = true;
    }
  }
}

function hasActiveLoadedTail(normalized: readonly NormalizedRemoteMessage[]): boolean {
  let lastUserIndex = -1;
  for (let index = normalized.length - 1; index >= 0; index--) {
    if (isTurnBoundaryUserMessage(normalized[index])) {
      lastUserIndex = index;
      break;
    }
  }
  const tail = lastUserIndex < 0 ? normalized : normalized.slice(lastUserIndex + 1);
  if (tail.length === 0) return lastUserIndex >= 0;
  if (tail.some((message) => message.isStreaming === true)) return true;
  if (tail.some((message) => message.kind === 'tool' && message.toolSettled === false)) return true;
  let lastContent: NormalizedRemoteMessage | undefined;
  for (let index = tail.length - 1; index >= 0; index--) {
    if (tail[index].kind !== 'system') {
      lastContent = tail[index];
      break;
    }
  }
  if (!lastContent) return false;
  if (lastContent.kind !== 'assistant' || isSubagentChildMessage(lastContent)) return true;
  return lastContent.turnCompleted !== true
    && tail.some(
      (message) =>
        message !== lastContent
        && message.kind === 'assistant'
        && message.turnCompleted === true
        && !isSubagentChildMessage(message),
    );
}

function isSubagentChildMessage(message: NormalizedRemoteMessage): boolean {
  const parent = message.source.agentMeta?.parentUuid;
  return typeof parent === 'string' && parent.length > 0;
}

export function scopeUnsettledToolsToActiveTail(
  normalized: readonly NormalizedRemoteMessage[],
  isSessionStreaming = false,
): void {
  let lastUserIndex = -1;
  for (let index = normalized.length - 1; index >= 0; index--) {
    if (isTurnBoundaryUserMessage(normalized[index])) {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return;
  let settleBeforeIndex = lastUserIndex;
  for (let index = normalized.length - 1; index > lastUserIndex; index--) {
    const message = normalized[index];
    if (
      message.kind === 'assistant'
      && message.body.trim().length > 0
      && message.isStreaming !== true
      && !isSubagentChildMessage(message)
      && (!isSessionStreaming || message.turnCompleted === true)
    ) {
      settleBeforeIndex = index;
      break;
    }
  }
  for (let index = 0; index < settleBeforeIndex; index++) {
    const message = normalized[index];
    if (message.kind === 'tool' && message.toolSettled === false) {
      message.toolSettled = true;
    }
  }
}

export function insertMobileForkOriginItem(
  items: MobileMessageRenderItem[],
  forkOrigin: MobileForkOrigin | null | undefined,
): MobileMessageRenderItem[] {
  if (!forkOrigin) return items;
  const forkCreatedMs = Date.parse(forkOrigin.forkedSessionCreatedAt);
  if (Number.isNaN(forkCreatedMs)) return items;

  let hasLoadedItemBeforeFork = false;
  const insertAt = items.findIndex((item) => {
    const itemMs = mobileRenderItemStartMs(item);
    if (itemMs !== null && itemMs < forkCreatedMs) {
      hasLoadedItemBeforeFork = true;
      return false;
    }
    return itemMs !== null && itemMs >= forkCreatedMs;
  });
  if (!hasLoadedItemBeforeFork || insertAt < 0) return items;

  const marker: MobileForkOriginItem = {
    type: 'fork_origin',
    key: `fork-origin-${forkOrigin.parentSessionId}-${forkOrigin.forkedAtMessageId}`,
    parentSessionId: forkOrigin.parentSessionId,
    forkedAtMessageId: forkOrigin.forkedAtMessageId,
  };
  return [...items.slice(0, insertAt), marker, ...items.slice(insertAt)];
}

function mobileRenderItemStartMs(item: MobileMessageRenderItem | MobileWorkChildItem): number | null {
  if (item.type === 'message' || item.type === 'thinking') return messageCreatedMs(item.message);
  if (item.type === 'tool_group' || item.type === 'tool_media') return messageCreatedMs(item.tools[0]);
  if (item.type === 'todo' || item.type === 'agent_task') return parseCreatedMs(item.createdAt);
  if (item.type === 'work_group') {
    for (const child of item.children) {
      const childMs = mobileRenderItemStartMs(child);
      if (childMs !== null) return childMs;
    }
  }
  if (item.type === 'subagent_group' || item.type === 'silent_turns') {
    for (const child of item.type === 'subagent_group' ? item.childItems : item.turns.flatMap(turn => turn.items)) {
      const childMs = mobileRenderItemStartMs(child);
      if (childMs !== null) return childMs;
    }
  }
  return null;
}

function messageCreatedMs(message: NormalizedRemoteMessage | undefined): number | null {
  return parseCreatedMs(message?.createdAt);
}

function parseCreatedMs(createdAt: string | undefined): number | null {
  if (!createdAt) return null;
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? ms : null;
}

export { formatDuration };
