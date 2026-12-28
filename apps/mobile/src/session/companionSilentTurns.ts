import { isSharedTaskPeer } from '@cindy/device-link';
import { agentTaskItemStatus, isRunningAgentTaskItem, isSteerUserRow } from '@cindy/maker-shared/message-render';
import {
  foldSilentTurns,
  isFoldableSilentReply,
  isInternalTurnOrigin,
  isProblemReport,
  type SilentTurnGate,
  type SilentTurnRow,
} from '@cindy/maker-shared/silent-turn-fold';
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

function describeUserRow(message: NormalizedRemoteMessage): SilentTurnRow {
  if (message.systemCardType) return VISIBLE;
  const { source } = message;
  const internal = isInternalTurnOrigin(source.agentMeta?.origin) && !message.isSyntheticTrigger
    && !message.sourcePlugin && !message.hookSource && !carriesFiles(message);
  const quiet = internal && !isProblemReport(source.agentMeta?.origin);
  if (isSteerUserRow(source)) return quiet ? STEP : VISIBLE;
  if (!internal) return BOUNDARY;
  const batchHead = source.agentMeta?.queuedBatchHeadClientId;
  if (typeof batchHead === 'string' && batchHead !== source.clientId) return quiet ? STEP : VISIBLE;
  return { kind: 'trigger', turnId: source.clientId, silenced: quiet && source.agentMeta?.turnSilenced === true };
}

function isQuietStep(item: MobileWorkChildItem): boolean {
  if (item.type === 'work_group') return item.children.every(isQuietStep);
  if (item.type === 'agent_task') return agentTaskItemStatus(item) !== 'failed';
  if (item.type === 'thinking' || item.type === 'tool_group') return true;
  if (item.type !== 'message') return false;
  const { message } = item;
  if (message.systemCardType) return message.systemCardType === 'context-rebuild';
  if (message.kind === 'thinking' || message.kind === 'tool') return true;
  return message.kind === 'assistant' && !carriesFiles(message) && !carriesInteraction(message) && !reportsProblem(message)
    && isFoldableSilentReply(message.body);
}

function hasRunningStep(item: MobileWorkChildItem): boolean {
  if (item.type !== 'work_group') return isRunningAgentTaskItem(item);
  return item.isStreaming === true || item.hasRunningTools === true || item.children.some(hasRunningStep);
}

function describeReply(message: NormalizedRemoteMessage): SilentTurnRow {
  if (message.isStreaming) return { kind: 'process', running: true };
  const results = message.source.agentMeta?.botTaskResults;
  const plain = !message.systemCardType && !message.companion && !message.sourceGroup && !message.explicitDelivery
    && !message.isSyntheticTrigger && !carriesFiles(message) && !carriesInteraction(message) && !reportsProblem(message)
    && !(Array.isArray(results) && results.length);
  return plain ? { kind: 'reply', text: message.body, completed: message.turnCompleted === true } : VISIBLE;
}

export function describeCompanionRow(item: MobileMessageRenderItem): SilentTurnRow {
  switch (item.type) {
    case 'pending_send':
    case 'fork_origin':
    case 'history_gap':
      return BOUNDARY;
    case 'bot_started_tasks':
      return { kind: 'handoff' };
    case 'work_group':
      return item.teammateJournal && isQuietStep(item) ? { kind: 'process', running: hasRunningStep(item) } : VISIBLE;
    case 'message':
      if (item.message.kind === 'user') return describeUserRow(item.message);
      return item.message.kind === 'assistant' ? describeReply(item.message) : VISIBLE;
    default:
      return VISIBLE;
  }
}

export interface CompanionSilentTurnProjection {
  items: readonly MobileMessageRenderItem[];
  shownTurnIds: string[];
  heldTurns: MobileSilentTurn[];
}

export function projectCompanionSilentTurns(
  items: readonly MobileMessageRenderItem[],
  gate: Pick<SilentTurnGate, 'keepOpen'>,
  hiddenTurnStarts: ReadonlySet<string> = NO_HIDDEN_STARTS,
): CompanionSilentTurnProjection {
  const held = new Set<string>();
  const folded = foldSilentTurns<MobileMessageRenderItem>(items, {
    describe: describeCompanionRow,
    startsHiddenTurn: item => hiddenTurnStarts.has(item.key),
    keepOpen: turnId => {
      if (!gate.keepOpen(turnId)) return false;
      held.add(turnId);
      return true;
    },
    create: ({ key, turns, preview }) => ({ type: 'silent_turns', key, turns, preview }),
  });
  const shownTurnIds: string[] = [];
  const heldTurns: MobileSilentTurn[] = [];
  let open: MobileSilentTurn | null = null;
  for (const item of folded) {
    const row = describeCompanionRow(item);
    if (row.kind === 'trigger') {
      shownTurnIds.push(row.turnId);
      open = held.has(row.turnId) ? { turnId: row.turnId, items: [] } : null;
      if (open) heldTurns.push(open);
    } else if (item.type === 'silent_turns' || row.kind === 'boundary' || hiddenTurnStarts.has(item.key)) open = null;
    open?.items.push(item);
  }
  return { items: folded.some(item => item.type === 'silent_turns') ? folded : items, shownTurnIds, heldTurns };
}

export function silentTurnItems(item: MobileSilentTurnsItem): MobileMessageRenderItem[] {
  return item.turns.flatMap(turn => turn.items);
}

export function unfoldSilentTurns(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[] {
  if (!items.some(item => item.type === 'silent_turns')) return items;
  return items.flatMap(item => item.type === 'silent_turns' ? silentTurnItems(item) : [item]);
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
  if (!groups.size || !items.some(item => item.type === 'silent_turns')) return groups;
  const result = new Map(groups);
  items.forEach((item, index) => {
    if (item.type !== 'silent_turns') return;
    const [firstKey, ...laterKeys] = silentTurnItems(item).map(child => child.key);
    const first = groups.get(firstKey!);
    if (first !== undefined) {
      result.set(item.key, first);
      result.delete(firstKey!);
    }
    const next = items[index + 1];
    if (next?.type !== 'message' || result.has(next.key) || !laterKeys.some(key => groups.has(key))) return;
    const at = Date.parse(next.message.createdAt);
    if (Number.isFinite(at)) result.set(next.key, at);
  });
  return result;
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
