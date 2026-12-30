import { collectOrcaDispatchEvidence, orcaDispatchToolFromCall, type OrcaDispatchEvidence } from '@cindy/maker-shared/orca-team';
import { collapseLegacyIdleGapCards, groupTeammateProcess, isSteerUserRow } from '@cindy/maker-shared/message-render';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { botTaskResultKey, readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import { HISTORY_GAP_SPLIT_MS } from '@cindy/maker-shared/history-gap';
import { collectBotTurnContinuations } from '@cindy/maker-shared/botTimeline';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { startedTaskFromTool, type MobileBotStartedTask } from './companionStartedTasks';
import { isHiddenSyntheticTriggerItem, isHiddenTurnBoundary, type MobileMessageRenderItem, type MobileWorkGroupItem, type MobileWorkChildItem } from './messageRenderModel';

function companionRowKind(item: MobileMessageRenderItem) {
  if (item.type === 'work_group') return 'process';
  if (item.type === 'message') {
    if (item.message.companion) return 'artifact';
    if (item.message.kind === 'assistant' && !item.message.systemCardType) return 'reply';
    return 'boundary';
  }
  return item.type === 'pending_send' || item.type === 'fork_origin' || item.type === 'history_gap' ? 'boundary' : 'artifact';
}

export function companionTurnContinuations(items: readonly MobileMessageRenderItem[]): ReadonlySet<string> {
  return collectBotTurnContinuations(items, item => {
    const start = item.type === 'work_group' ? item.startedAtMs
      : 'message' in item ? Date.parse(item.message.createdAt) : undefined;
    return {
      kind: companionRowKind(item),
      completed: item.type === 'message' && item.message.turnCompleted === true,
      start,
      end: item.type === 'work_group' && start !== undefined ? start + (item.durationMs ?? 0) : start,
    };
  });
}

export function companionTimeGroupRows(
  items: readonly MobileMessageRenderItem[],
  groups: ReadonlyMap<string, number>,
  continuations: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const rows = new Map<string, number>();
  let processKey: string | undefined;
  for (const item of items) {
    const kind = companionRowKind(item);
    if (kind === 'process') {
      if (processKey === undefined || !continuations.has(item.key)) processKey = item.key;
      continue;
    }
    const timestamp = groups.get(item.key);
    if (timestamp !== undefined) {
      const owner = kind === 'reply' && continuations.has(item.key) ? processKey : undefined;
      rows.set(owner ?? item.key, timestamp);
    }
    if (timestamp !== undefined || kind === 'reply' || kind === 'boundary') processKey = undefined;
  }
  return rows;
}

const expandWorkGroups = (items: readonly MobileMessageRenderItem[]): MobileMessageRenderItem[] =>
  items.flatMap(item => item.type === 'work_group' ? expandWorkGroups(item.children) : [item]);

function withoutPrivateProse<T extends MobileMessageRenderItem>(items: readonly T[]): T[] {
  return items.filter(item => !(item.type === 'message' && item.message.kind === 'assistant'
    && !item.message.systemCardType && !item.message.companion
    && item.message.source.agentMeta?.botPrivateReply === true)).map(item => {
    if (item.type !== 'work_group') return item;
    const children = withoutPrivateProse(item.children);
    return children.length === item.children.length && children.every((child, index) => child === item.children[index])
      ? item : { ...item, children };
  });
}

function liftReplies(group: MobileWorkGroupItem, isReply: (item: MobileMessageRenderItem) => boolean): MobileMessageRenderItem[] {
  if (!group.children.some(isReply)) return [group];
  const result: MobileMessageRenderItem[] = [];
  let pending: MobileWorkChildItem[] = [];
  let chunk = 0;
  let start = group.startedAtMs;
  const groupEnd = start !== undefined && group.durationMs !== undefined ? start + group.durationMs : undefined;
  const flush = (end: number | undefined) => {
    if (!pending.length) return;
    if (!group.deferred && pending.length === 1 && pending[0].type === 'work_group') result.push(pending[0]);
    else result.push({
      ...group, key: chunk === 0 ? group.key : `${group.key}~${pending[0].key}`,
      children: pending, startedAtMs: start,
      durationMs: start !== undefined && end !== undefined && end >= start ? end - start : undefined,
      deferred: chunk === 0 ? group.deferred : undefined,
    });
    pending = [];
    chunk++;
  };
  for (const child of group.children) {
    if (isReply(child) && child.type === 'message') {
      const time = Date.parse(child.message.createdAt);
      const at = Number.isFinite(time) ? time : undefined;
      flush(at);
      result.push(child);
      start = at;
    } else pending.push(child);
  }
  flush(groupEnd);
  return result;
}

function withoutProcessFolds(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[] {
  if (!items.some(item => item.type === 'work_group' && item.openTail !== undefined)) return items;
  return items.flatMap((item): MobileMessageRenderItem[] =>
    item.type === 'work_group' && item.openTail !== undefined ? item.children : [item]);
}

export function companionConversationItems(
  items: readonly MobileMessageRenderItem[],
  keepHiddenBoundaries = false,
): MobileMessageRenderItem[] {
  items = withoutPrivateProse(withoutProcessFolds(items));
  const sealed = new Set<string>();
  let sealedRun = false;
  let nextAssistantAt: number | null = null;
  for (const item of expandWorkGroups(items).reverse()) {
    if (item.type !== 'message' || item.message.kind !== 'assistant' || item.message.failedSamplingAttempt || !item.message.body.trim() || item.message.systemCardType
      || item.message.source.agentMeta?.assistantPhase === 'commentary') {
      sealedRun = false;
      nextAssistantAt = null;
    } else {
      const createdAt = Date.parse(item.message.createdAt);
      if (Number.isFinite(createdAt)) {
        if (nextAssistantAt !== null && nextAssistantAt - createdAt > HISTORY_GAP_SPLIT_MS) sealedRun = false;
        nextAssistantAt = createdAt;
      }
      sealedRun ||= item.message.turnCompleted === true;
      if (sealedRun) sealed.add(item.key);
    }
  }
  const isAddressedReply = (item: MobileMessageRenderItem) => item.type === 'message'
    && item.message.kind === 'assistant' && !item.message.failedSamplingAttempt
    && !!item.message.body.trim()
    && (item.message.source.agentMeta?.assistantPhase !== 'commentary' || item.message.explicitDelivery || hasRichAnswer(item.message.body))
    && (item.message.source.agentMeta?.assistantPhase === 'final_answer' || item.message.turnCompleted
      || sealed.has(item.key) || Boolean(item.message.sourceGroup) || item.message.explicitDelivery || hasRichAnswer(item.message.body));
  const flattened = items.flatMap(item => item.type === 'work_group' ? liftReplies(item, isAddressedReply) : [item]);
  const attached = new Set(flattened.flatMap(item => item.type === 'message'
    && item.message.kind === 'assistant' && !item.message.failedSamplingAttempt && item.message.turnCompleted === true && item.message.body.trim()
    ? readBotTaskResults(item.message.source.agentMeta?.botTaskResults).map(botTaskResultKey) : []));
  const visible = flattened.filter(item => {
    if (item.type === 'message' && item.message.companion?.kind === 'task'
      && item.message.companion.meta.role === 'delegation-result'
      && attached.has(botTaskResultKey(item.message.companion.meta))) return false;
    if (item.type === 'thinking') return false;
    if (item.type !== 'message') return true;
    if (isHiddenSyntheticTriggerItem(item)) return keepHiddenBoundaries && isHiddenTurnBoundary(item);
    const message = item.message;
    if (message.kind === 'assistant' && message.failedSamplingAttempt) return false;
    if (message.isSyntheticTrigger && message.systemCardType === 'auto-resume') {
      return message.systemCardData?.live === true;
    }
    if (message.systemCardType) return true;
    if (message.kind === 'thinking' || message.kind === 'tool') return false;
    return true;
  });
  return visible;
}

function itemStart(item: MobileMessageRenderItem): number | null {
  if (item.type === 'work_group') {
    if (typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)) return item.startedAtMs;
    for (const child of item.children) {
      const childStart = itemStart(child);
      if (childStart !== null) return childStart;
    }
    return null;
  }
  const at = 'message' in item ? Date.parse(item.message.createdAt) : 'createdAt' in item && typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : NaN;
  return Number.isFinite(at) ? at : null;
}

function itemEnd(item: MobileMessageRenderItem, start: number | null): number | null {
  if (item.type !== 'work_group') return start;
  const recordedEnd = start !== null && typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)
    ? start + Math.max(0, item.durationMs)
    : null;
  let childLatest: number | null = null;
  for (const child of item.children) {
    const childEnd = itemEnd(child, itemStart(child));
    if (childEnd !== null) childLatest = childLatest === null ? childEnd : Math.max(childLatest, childEnd);
  }
  if (recordedEnd !== null && childLatest !== null) return Math.max(recordedEnd, childLatest);
  return recordedEnd ?? childLatest;
}

export function companionProcessItems(
  items: readonly MobileMessageRenderItem[],
  isStreaming: boolean,
  onHiddenTurnStart?: (first: MobileMessageRenderItem) => void,
): MobileMessageRenderItem[] {
  const visible = companionConversationItems(items, true);
  const addressed = new Set<MobileMessageRenderItem>();
  let sealed = false;
  for (let i = visible.length - 1; i >= 0; i--) {
    const item = visible[i]!;
    if (item.type !== 'message' || item.message.kind !== 'assistant' || item.message.systemCardType
      || item.message.source.agentMeta?.assistantPhase === 'commentary') { sealed = false; continue; }
    sealed ||= item.message.turnCompleted === true || item.message.source.agentMeta?.assistantPhase === 'final_answer';
    if (sealed || item.message.sourceGroup || item.message.explicitDelivery || hasRichAnswer(item.message.body)) addressed.add(item);
  }
  const lastUser = visible.findLastIndex(item => item.type === 'message' && item.message.kind === 'user'
    && (isHiddenTurnBoundary(item) || (!item.message.isSyntheticTrigger && !item.message.systemCardType)));
  const lastCompleted = visible.findLastIndex(item => item.type === 'message' && item.message.turnCompleted === true);
  const liveItems = new Set(isStreaming ? visible.slice(Math.max(lastUser, lastCompleted) + 1) : []);
  const grouped = groupTeammateProcess(visible, {
    children: item => item.type === 'work_group' ? item.children : undefined,
    isProgress: item => item.type === 'agent_task'
      || (item.type === 'message' && item.message.kind === 'assistant' && !item.message.systemCardType
        && !addressed.has(item) && (item.message.source.agentMeta?.assistantPhase === 'commentary'
          || (liveItems.has(item)))),
    isRecovery: item => item.type === 'message' && ['auto-resume', 'context-rebuild'].includes(item.message.systemCardType ?? ''),
    start: itemStart,
    end: item => itemEnd(item, itemStart(item)),
    isReply: item => item.type === 'message' && item.message.kind === 'assistant' && !item.message.systemCardType,
    isHiddenBoundary: isHiddenTurnBoundary,
    onHiddenTurnStart,
    isBoundaryStart: item => item.type === 'message' && item.message.kind === 'user'
      && !isSteerUserRow(item.message.source) && !item.message.systemCardType,
    streaming: item => item.type === 'work_group' ? item.isStreaming === true : liveItems.has(item),
    create: (children, key, streaming, start, end): MobileMessageRenderItem => ({ type: 'work_group', teammateJournal: true, key,
      children: collapseLegacyIdleGapCards(children as MobileWorkChildItem[], child => child.type === 'message' ? {
        clientId: child.message.source.clientId || child.message.source.id || child.message.key,
        systemCardType: child.message.systemCardType,
        systemCardData: child.message.systemCardData,
      } : undefined), isStreaming: streaming,
      ...(start !== null ? { startedAtMs: start } : {}),
      ...(start !== null && end !== null ? { durationMs: Math.max(0, end - start) } : {}) }),
  });
  return attachCompanionStartedTasks(grouped);
}

function collectItemStartedTasks(
  item: MobileMessageRenderItem | MobileWorkChildItem,
  tasks: Map<string, MobileBotStartedTask>,
  pendingBatches: Set<string>,
): void {
  function addEvidence(evidence?: OrcaDispatchEvidence) {
    for (const task of collectOrcaDispatchEvidence(evidence, pendingBatches)) {
      const key = `orca:${task.orcaWorkerRef ? 'ref:' : ''}${task.sessionId}`;
      tasks.set(key, { ...task, title: task.title ?? tasks.get(key)?.title ?? null });
    }
  }
  if (item.type === 'message') addEvidence(item.message.orcaDispatchEvidence);
  if (item.type === 'tool_group') {
    for (const tool of item.tools) {
      addEvidence(tool.orcaDispatchEvidence);
      if (!tool.secondaryBody || !/(?:send_to_session|call_tool)$/.test(tool.label)) continue;
      const { toolName, mcpToolName, input } = parseMessageToolUse(tool.source);
      if (orcaDispatchToolFromCall(mcpToolName ?? toolName, input)) continue;
      const task = startedTaskFromTool(toolName, input, tool.secondaryBody);
      if (!task) continue;
      const previous = tasks.get(task.sessionId);
      tasks.set(task.sessionId, previous ? {
        ...task, created: task.created || previous.created, title: task.title ?? previous.title,
      } : task);
    }
    return;
  }
  if (item.type === 'work_group') {
    for (const child of item.children) collectItemStartedTasks(child, tasks, pendingBatches);
    return;
  }
  if (item.type === 'subagent_group') {
    for (const child of item.childItems) collectItemStartedTasks(child, tasks, pendingBatches);
  }
}

function isVisibleCompanionReply(
  item: MobileMessageRenderItem,
): item is Extract<MobileMessageRenderItem, { type: 'message' }> {
  return item.type === 'message'
    && item.message.kind === 'assistant'
    && !item.message.systemCardType
    && !item.message.companion
    && item.message.body.trim().length > 0;
}

function isStartedTaskTurnBoundary(item: MobileMessageRenderItem): boolean {
  if (item.type === 'pending_send' || item.type === 'fork_origin' || item.type === 'history_gap') return true;
  return item.type === 'message' && item.message.kind === 'user' && !item.message.systemCardType
    && !isSteerUserRow(item.message.source);
}

export function attachCompanionStartedTasks(items: MobileMessageRenderItem[]): MobileMessageRenderItem[];
export function attachCompanionStartedTasks(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[];
export function attachCompanionStartedTasks(items: readonly MobileMessageRenderItem[]): readonly MobileMessageRenderItem[] {
  const tasks = new Map<string, MobileBotStartedTask>();
  const pendingBatches = new Set<string>();
  let output: MobileMessageRenderItem[] | undefined;
  let firstKey: string | undefined;
  let replyIndex = -1;
  let previousEnd: number | null = null;

  function finishTurn(end: number) {
    if (tasks.size) {
      output ??= items.slice(0, end);
      const started = Array.from(tasks.values());
      const reply = output[replyIndex];
      if (reply?.type === 'message') {
        output[replyIndex] = { ...reply, message: { ...reply.message, botStartedTasks: started } };
      } else {
        const standalone = started.filter(task => !task.orcaDispatch);
        if (standalone.length) output.push({ type: 'bot_started_tasks', key: `started-tasks-${firstKey}`, tasks: standalone });
      }
      tasks.clear();
    }
    pendingBatches.clear();
    firstKey = undefined;
    replyIndex = -1;
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const start = itemStart(item);
    if (isStartedTaskTurnBoundary(item) || (start !== null && previousEnd !== null && start - previousEnd > HISTORY_GAP_SPLIT_MS)) {
      finishTurn(index);
      firstKey = item.type === 'message' ? item.message.source.clientId || item.key : item.key;
    }
    const end = itemEnd(item, start);
    if (end !== null) previousEnd = Math.max(previousEnd ?? end, end);
    firstKey ??= item.key;
    const position = output?.length ?? index;
    output?.push(item);
    collectItemStartedTasks(item, tasks, pendingBatches);
    if (isVisibleCompanionReply(item)) {
      replyIndex = position;
      if (item.message.turnCompleted) finishTurn(index + 1);
    }
  }
  finishTurn(items.length);
  return output ?? items;
}
