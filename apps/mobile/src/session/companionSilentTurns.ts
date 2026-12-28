import { isSharedTaskPeer } from '@cindy/device-link';
import { agentTaskItemStatus, isRunningAgentTaskItem, isSteerUserRow } from '@cindy/maker-shared/message-render';
import {
  foldSilentTurns,
  isFoldableSilentReply,
  isInternalTurnOrigin,
  isProblemReport,
  NO_SILENT_TURN_TOPICS,
  silentTurnTimeGroupRows,
  silentTurnTopicEntry,
  unfoldSilentTurnContents,
  type SilentTurnGate,
  type SilentTurnRow,
  type SilentTurnTopics,
} from '@cindy/maker-shared/silent-turn-fold';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { toolCallNeedsAttention } from '@cindy/maker-shared/task-dispatch-outcome';
import { companionReplyQuoteFor } from './companionReplyQuote';
import { orcaDispatchBlockId, type MobileBotStartedTask } from './companionStartedTasks';
import { isFoldableBlockExpanded } from './expandedBlockMemory';
import type { NormalizedRemoteMessage } from './messageNormalize';
import { reconcileMobileMessageRenderItems } from './messageRenderReconcile';
import type {
  MobileMessageRenderItem,
  MobileSilentTurn,
  MobileSilentTurnsItem,
  MobileWorkChildItem,
} from './messageRenderModel';

const VISIBLE: SilentTurnRow = { kind: 'visible' };
const BOUNDARY: SilentTurnRow = { kind: 'boundary' };
const STEP: SilentTurnRow = { kind: 'process', running: false };
const NO_HIDDEN_STARTS: ReadonlySet<string> = new Set();

export function foldsCompanionSilentTurns(options: {
  companionChat: boolean;
  thread: boolean;
  shareSelectionActive: boolean;
  deviceId: string | null | undefined;
}): boolean {
  return options.companionChat && !options.thread && !options.shareSelectionActive
    && !isSharedTaskPeer(options.deviceId);
}

function carriesFiles(message: NormalizedRemoteMessage): boolean {
  return Boolean(message.attachments?.length || message.media?.length || message.files?.length);
}

function carriesInteraction(message: NormalizedRemoteMessage): boolean {
  return Boolean(message.askUserCard || message.authorization || message.voiceCall || message.orcaCard
    || message.cardIds?.length || message.turnEndCardIds?.length);
}

function reportsProblem(message: NormalizedRemoteMessage): boolean {
  return Boolean(message.failedSamplingAttempt || message.errorReason || message.rawError
    || message.actionRequired || message.modelMismatch);
}

function isWrittenByUser(message: NormalizedRemoteMessage): boolean {
  return !message.source.agentMeta?.origin && !message.isSyntheticTrigger && !message.sourcePlugin
    && !message.sourceGroup && !message.hookSource && !message.companion && !message.orcaCard;
}

function visibleTopic(message: NormalizedRemoteMessage, topics: SilentTurnTopics): string | undefined {
  const { source } = message;
  return companionReplyQuoteFor(message) ? topics.get(source.clientId || source.id)?.sessionId : undefined;
}

function describeUserRow(message: NormalizedRemoteMessage, topics: SilentTurnTopics): SilentTurnRow {
  if (message.systemCardType) return VISIBLE;
  const { source } = message;
  const internal = isInternalTurnOrigin(source.agentMeta?.origin) && !message.isSyntheticTrigger
    && !message.sourcePlugin && !message.hookSource && !carriesFiles(message);
  const topicSessionId = visibleTopic(message, topics);
  const batchHead = source.agentMeta?.queuedBatchHeadClientId;
  const quiet = internal && !isProblemReport(source.agentMeta?.origin) && !topicSessionId
    && !message.hasOpenQuestion;
  if (isSteerUserRow(source)) return quiet ? STEP : VISIBLE;
  if (!internal) {
    return isWrittenByUser(message)
      ? { kind: 'prompt', turnId: source.clientId, silenced: source.agentMeta?.turnSilenced === true && !message.hasOpenQuestion, ...(topicSessionId ? { topicSessionId } : {}),
          ...(typeof batchHead === 'string' ? { batchId: batchHead } : {}) }
      : BOUNDARY;
  }
  if (typeof batchHead === 'string' && batchHead !== source.clientId) return quiet ? STEP : VISIBLE;
  return { kind: 'trigger', turnId: source.clientId, silenced: quiet && source.agentMeta?.turnSilenced === true };
}

function isUnresolvedDispatch(tool: NormalizedRemoteMessage): boolean {
  const { toolName, mcpToolName, input } = parseMessageToolUse(tool.source);
  return toolCallNeedsAttention({
    toolName: mcpToolName ?? toolName, input, result: tool.secondaryBody, isError: tool.toolResultIsError,
  });
}

function isQuietStep(item: MobileWorkChildItem): boolean {
  if (item.type === 'work_group') return item.children.every(isQuietStep);
  if (item.type === 'agent_task') return agentTaskItemStatus(item) !== 'failed';
  if (item.type === 'thinking') return true;
  if (item.type === 'tool_group') return !item.tools.some(isUnresolvedDispatch);
  if (item.type !== 'message') return false;
  const { message } = item;
  if (message.systemCardType) return message.systemCardType === 'context-rebuild';
  if (message.kind === 'thinking') return true;
  if (message.kind === 'tool') return !isUnresolvedDispatch(message);
  return message.kind === 'assistant' && !carriesFiles(message) && !carriesInteraction(message) && !reportsProblem(message)
    && isFoldableSilentReply(message.body);
}

function hasRunningStep(item: MobileWorkChildItem): boolean {
  if (item.type !== 'work_group') return isRunningAgentTaskItem(item);
  return item.isStreaming === true || item.hasRunningTools === true || item.children.some(hasRunningStep);
}

function describeReply(message: NormalizedRemoteMessage, topics: SilentTurnTopics): SilentTurnRow {
  if (message.isStreaming) return { kind: 'process', running: true };
  const results = message.source.agentMeta?.botTaskResults;
  const plain = !message.systemCardType && !message.companion && !message.sourceGroup && !message.explicitDelivery
    && !message.isSyntheticTrigger && !carriesFiles(message) && !carriesInteraction(message) && !reportsProblem(message)
    && !(Array.isArray(results) && results.length);
  if (!plain) return VISIBLE;
  const tasks = message.botStartedTasks ?? [];
  return silentTurnTopicEntry(message.source.clientId || message.source.id, topics, tasks)
    ?? { kind: 'reply', text: message.body, completed: message.turnCompleted === true, tasks };
}

export function describeCompanionRow(item: MobileMessageRenderItem, topics: SilentTurnTopics = NO_SILENT_TURN_TOPICS): SilentTurnRow {
  switch (item.type) {
    case 'pending_send':
    case 'fork_origin':
    case 'history_gap':
      return BOUNDARY;
    case 'bot_started_tasks':
      return { kind: 'handoff', tasks: item.tasks };
    case 'work_group':
      return item.teammateJournal && isQuietStep(item) ? { kind: 'process', running: hasRunningStep(item) } : VISIBLE;
    case 'message':
      if (item.message.kind === 'user') return describeUserRow(item.message, topics);
      return item.message.kind === 'assistant' ? describeReply(item.message, topics) : VISIBLE;
    default:
      return VISIBLE;
  }
}

const entriesWithoutTasks = new WeakMap<MobileMessageRenderItem, MobileMessageRenderItem>();

function withoutTasks(item: MobileMessageRenderItem): MobileMessageRenderItem {
  if (item.type !== 'message' || !item.message.botStartedTasks) return item;
  const known = entriesWithoutTasks.get(item);
  if (known) return known;
  const { botStartedTasks: _tasks, ...message } = item.message;
  const entry: MobileMessageRenderItem = { ...item, message };
  entriesWithoutTasks.set(item, entry);
  return entry;
}

export interface CompanionSilentTurnProjection {
  items: readonly MobileMessageRenderItem[];
  shownTurnIds: string[];
  shownFinishedTurnIds: string[];
  heldTurns: MobileSilentTurn[];
}

export function projectCompanionSilentTurns(
  items: readonly MobileMessageRenderItem[],
  gate: Pick<SilentTurnGate, 'keepOpen'>,
  hiddenTurnStarts: ReadonlySet<string> = NO_HIDDEN_STARTS,
  topics: SilentTurnTopics = NO_SILENT_TURN_TOPICS,
): CompanionSilentTurnProjection {
  const held = new Set<string>();
  const folded = foldSilentTurns<MobileMessageRenderItem>(items, {
    describe: item => describeCompanionRow(item, topics),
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
  const shownFinishedTurnIds: string[] = [];
  const heldTurns: MobileSilentTurn[] = [];
  let open: MobileSilentTurn | null = null;
  for (const item of folded) {
    const row = describeCompanionRow(item, topics);
    if ((row.kind === 'trigger' || row.kind === 'prompt') && !foldedIds.has(row.turnId)) {
      shownTurnIds.push(row.turnId);
      if (row.silenced) shownFinishedTurnIds.push(row.turnId);
      open = held.has(row.turnId) ? { turnId: row.turnId, items: [] } : null;
      if (open) heldTurns.push(open);
    } else if (item.type === 'silent_turns' || row.kind === 'boundary' || row.kind === 'prompt' || hiddenTurnStarts.has(item.key)) open = null;
    open?.items.push(item);
  }
  return { items: folded.some(item => item.type === 'silent_turns') ? folded : items, shownTurnIds, shownFinishedTurnIds, heldTurns };
}

export function silentTurnItems(item: MobileSilentTurnsItem): MobileMessageRenderItem[] {
  return item.turns.flatMap(turn => turn.items);
}

const contentsOf = (item: MobileMessageRenderItem) => item.type === 'silent_turns' ? item.turns : null;

export function unfoldSilentTurns(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[] {
  return items.some(item => item.type === 'silent_turns') ? unfoldSilentTurnContents(items, contentsOf) : items;
}

export function mobileRowIndexForItemKey(items: readonly MobileMessageRenderItem[], key: string | null | undefined): number {
  if (!key) return -1;
  const direct = items.findIndex(item => item.key === key);
  return direct >= 0 ? direct : items.findIndex(item => item.type === 'silent_turns'
    && item.turns.some(turn => turn.items.some(child => child.key === key)));
}

export function silentTurnTimeGroups(
  items: readonly MobileMessageRenderItem[],
  groups: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  if (!items.some(item => item.type === 'silent_turns')) return groups;
  return silentTurnTimeGroupRows(items, groups, contentsOf, item => item.type === 'message' ? item.message.createdAt : undefined);
}

export function silentTurnTasks(item: MobileSilentTurnsItem): MobileBotStartedTask[] {
  const tasks = new Map<string, MobileBotStartedTask>();
  for (const child of silentTurnItems(item)) {
    const started = child.type === 'bot_started_tasks' ? child.tasks
      : child.type === 'message' ? child.message.botStartedTasks : undefined;
    for (const task of started ?? []) if (!task.orcaDispatch) tasks.set(task.sessionId, task);
  }
  return [...tasks.values()];
}

export const silentTurnBlockId = (turnId: string): string => `silent-turn:${turnId}`;

export const letterBlockId = (itemKey: string): string => `letter:${itemKey}`;

export function silentTurnWasOpened(turn: MobileSilentTurn, accountGeneration: number, deviceId?: string): boolean {
  return turn.items.some(item => item.type === 'work_group'
    ? isFoldableBlockExpanded(`${item.key}:manual`) && isFoldableBlockExpanded(item.key)
    : isFoldableBlockExpanded(letterBlockId(item.key))
      || isFoldableBlockExpanded(orcaDispatchBlockId(accountGeneration, deviceId, item.key)));
}

export function reuseSilentTurns(
  previous: readonly MobileMessageRenderItem[],
  next: readonly MobileMessageRenderItem[],
): readonly MobileMessageRenderItem[] {
  const prior = new Map(previous.flatMap(item => item.type === 'silent_turns' ? [[item.key, item] as const] : []));
  if (!prior.size) return next;
  return next.map(item => {
    const before = item.type === 'silent_turns' ? prior.get(item.key) : undefined;
    return before ? reconcileMobileMessageRenderItems([before], [item])[0]! : item;
  });
}
