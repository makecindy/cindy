import { isSteerUserRow } from '@cindy/maker-shared/message-render';
import {
  foldSilentTurns,
  isFoldableSilentReply,
  NO_SILENT_TURN_TOPICS,
  silentTurnTimeGroupRows,
  silentTurnTopicEntry,
  unfoldSilentTurnContents,
  type SilentTurnGate,
  type SilentTurnRow,
  type SilentTurnTopics,
} from '@cindy/maker-shared/silent-turn-fold';
import { toolCallNeedsAttention } from '@cindy/maker-shared/task-dispatch-outcome';
import { parseOrcaCommunicationContent } from '@/components/chat/userMessageDisplayText';
import type { BotStartedTask } from '@/components/chat/BotStartedTasks';
import {
  agentTaskStatusOf,
  isRunningAgentTask,
  type RenderItem,
  type SilentTurnsRenderItem,
} from '@/components/chat/messageWorkGroups';
import { isBlockExpanded } from '@/hooks/useExpandedBlockMemory';
import type { ChatMessage } from '@/lib/makerChatStore';

const VISIBLE: SilentTurnRow = { kind: 'visible' };
const BOUNDARY: SilentTurnRow = { kind: 'boundary' };
const STEP: SilentTurnRow = { kind: 'process', running: false };

function hasAttachments(message: ChatMessage): boolean {
  return Boolean(message.images?.length || message.files?.length);
}

function isInternalLetter(message: ChatMessage): boolean {
  const origin = message.automationOrigin;
  return origin?.kind === 'session' && !origin.groupRequest && !origin.groupThread
    && !message.sourcePlugin && !message.hookSource && !hasAttachments(message);
}

function isWrittenByUser(message: ChatMessage): boolean {
  return !message.automationOrigin && !message.sourcePlugin && !message.sourceGroup && !message.hookSource
    && !message.isSyntheticTrigger && !message.blockedByGhost && !message.isPendingPersist
    && !parseOrcaCommunicationContent(message.content);
}

function describeUserRow(message: ChatMessage, topics: SilentTurnTopics): SilentTurnRow {
  if (message.systemCardType) return VISIBLE;
  const internal = isInternalLetter(message);
  const topicSessionId = topics.get(message.clientId)?.sessionId;
  const quiet = internal && !message.problemReport && !topicSessionId;
  if (isSteerUserRow(message)) return quiet ? STEP : VISIBLE;
  if (!internal) {
    return isWrittenByUser(message)
      ? { kind: 'prompt', turnId: message.clientId, silenced: message.turnSilenced === true, ...(topicSessionId ? { topicSessionId } : {}),
          ...(message.queuedBatchHeadClientId ? { batchId: message.queuedBatchHeadClientId } : {}) }
      : BOUNDARY;
  }
  if (message.queuedBatchHeadClientId && message.queuedBatchHeadClientId !== message.clientId) return quiet ? STEP : VISIBLE;
  return { kind: 'trigger', turnId: message.clientId, silenced: quiet && message.turnSilenced === true };
}

function hasUnresolvedDispatch(item: Extract<RenderItem, { type: 'tool_segment' }>): boolean {
  return item.toolCalls.some(call => toolCallNeedsAttention({
    toolName: call.mcpToolName ?? call.toolName ?? '',
    input: call.toolInput,
    result: item.resultMap.get(call.clientId),
    isError: item.resultIsErrorMap?.get(call.clientId),
  }));
}

function isQuietStep(item: RenderItem): boolean {
  if (item.type === 'work_group') return item.children.every(isQuietStep);
  if (item.type === 'agent_task') return agentTaskStatusOf(item) !== 'failed';
  if (item.type === 'tool_segment') return !hasUnresolvedDispatch(item);
  if (item.type !== 'message') return false;
  const { message } = item;
  if (message.role === 'thinking') return true;
  if (message.systemCardType) return message.systemCardType === 'context-rebuild';
  return message.role === 'assistant' && !hasAttachments(message) && !message.failedSamplingAttempt
    && isFoldableSilentReply(message.content);
}

function hasRunningStep(item: RenderItem): boolean {
  if (item.type === 'work_group') return item.isStreaming || item.children.some(hasRunningStep);
  return isRunningAgentTask(item);
}

function describeReply(message: ChatMessage, topics: SilentTurnTopics): SilentTurnRow {
  if (message.isStreaming) return { kind: 'process', running: true };
  const plain = !message.systemCardType && !hasAttachments(message) && !message.sourceGroup
    && !message.explicitDelivery && !message.failedSamplingAttempt && !message.replyAccess
    && !message.botTaskResults?.length && !message.botStarterOptions?.length;
  if (!plain) return VISIBLE;
  const tasks = message.botStartedTasks ?? [];
  return silentTurnTopicEntry(message.clientId, topics, tasks)
    ?? { kind: 'reply', text: message.content, completed: message.turnCompleted === true, tasks };
}

export function describeSilentTurnRow(item: RenderItem, topics: SilentTurnTopics = NO_SILENT_TURN_TOPICS): SilentTurnRow {
  if (item.type === 'fork_origin') return BOUNDARY;
  if (item.type === 'bot_started_tasks') return item.replyAccess ? VISIBLE : { kind: 'handoff', tasks: item.tasks };
  if (item.type === 'work_group') {
    return isQuietStep(item) ? { kind: 'process', running: hasRunningStep(item) } : VISIBLE;
  }
  if (item.type !== 'message') return VISIBLE;
  if (item.pending) return BOUNDARY;
  if (item.message.role === 'user') return describeUserRow(item.message, topics);
  return item.message.role === 'assistant' ? describeReply(item.message, topics) : VISIBLE;
}

const entriesWithoutTasks = new WeakMap<RenderItem, RenderItem>();

function withoutTasks(item: RenderItem): RenderItem {
  if (item.type !== 'message' || !item.message.botStartedTasks) return item;
  const known = entriesWithoutTasks.get(item);
  if (known) return known;
  const { botStartedTasks: _tasks, ...message } = item.message;
  const entry: RenderItem = { ...item, message };
  entriesWithoutTasks.set(item, entry);
  return entry;
}

export interface SilentTurnProjection {
  items: RenderItem[];
  shownTurnIds: string[];
  heldTurns: SilentTurnsRenderItem['turns'];
}

export function rowsWithOpenQuestion(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const asked = new Set<string>();
  let latest: string | undefined;
  for (const message of messages) {
    if (message.role === 'user') latest = message.clientId;
    else if (message.role === 'ask_user' && message.askUserStatus !== 'answered' && latest) asked.add(latest);
  }
  return asked;
}

export function projectSilentTurns(
  items: RenderItem[],
  hiddenTurnStarts: ReadonlySet<string>,
  gate: SilentTurnGate,
  topics: SilentTurnTopics = NO_SILENT_TURN_TOPICS,
  openQuestions: ReadonlySet<string> = new Set(),
): SilentTurnProjection {
  const describe = (item: RenderItem): SilentTurnRow => {
    const row = describeSilentTurnRow(item, topics);
    if (item.type !== 'message' || !openQuestions.has(item.message.clientId)) return row;
    return row.kind === 'trigger' || row.kind === 'prompt' ? { ...row, silenced: false } : row.kind === 'process' ? VISIBLE : row;
  };
  const held = new Set<string>();
  const folded = foldSilentTurns<RenderItem>(items, {
    describe,
    withoutTasks,
    startsHiddenTurn: item => hiddenTurnStarts.has(item.key),
    keepOpen: turnId => {
      if (!gate.keepOpen(turnId)) return false;
      held.add(turnId);
      return true;
    },
    create: ({ key, turns, preview }) => ({ type: 'silent_turns', key, turns, preview }),
  });
  const foldedIds = new Set(folded.flatMap(item => item.type === 'silent_turns' ? item.turns.map(turn => turn.turnId) : []));
  const shownTurnIds: string[] = [];
  const heldTurns: SilentTurnsRenderItem['turns'] = [];
  let open: SilentTurnsRenderItem['turns'][number] | null = null;
  for (const item of folded) {
    const row = describe(item);
    if ((row.kind === 'trigger' || row.kind === 'prompt') && !foldedIds.has(row.turnId)) {
      shownTurnIds.push(row.turnId);
      open = held.has(row.turnId) ? { turnId: row.turnId, items: [] } : null;
      if (open) heldTurns.push(open);
    } else if (item.type === 'silent_turns' || row.kind === 'boundary' || row.kind === 'prompt' || hiddenTurnStarts.has(item.key)) open = null;
    open?.items.push(item);
  }
  return { items: folded.some(item => item.type === 'silent_turns') ? folded : items, shownTurnIds, heldTurns };
}

export const letterBlockId = (clientId: string): string => `letter:${clientId}`;

export function silentTurnIsOpened(turn: SilentTurnsRenderItem['turns'][number]): boolean {
  return turn.items.some(item => {
    if (item.type === 'message') return isBlockExpanded(letterBlockId(item.message.clientId));
    if (item.type !== 'work_group') return false;
    const blockId = `work:${item.key.slice('work-'.length)}`;
    return isBlockExpanded(`${blockId}:manual`) && isBlockExpanded(blockId);
  });
}

const contentsOf = (item: RenderItem) => item.type === 'silent_turns' ? item.turns : null;

export function unfoldSilentTurns(items: RenderItem[]): RenderItem[] {
  return items.some(item => item.type === 'silent_turns') ? unfoldSilentTurnContents(items, contentsOf) : items;
}

export function silentTurnTimeGroups(
  items: readonly RenderItem[],
  groups: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  if (!items.some(item => item.type === 'silent_turns')) return groups;
  return silentTurnTimeGroupRows(items, groups, contentsOf, item => item.type === 'message' ? item.message.createdAt : undefined);
}

export function silentTurnTasks(item: SilentTurnsRenderItem): BotStartedTask[] {
  const tasks = new Map<string, BotStartedTask>();
  for (const child of item.turns.flatMap(turn => turn.items)) {
    const started = child.type === 'bot_started_tasks' ? child.tasks
      : child.type === 'message' ? child.message.botStartedTasks : undefined;
    for (const task of started ?? []) tasks.set(task.sessionId, task);
  }
  return [...tasks.values()];
}
