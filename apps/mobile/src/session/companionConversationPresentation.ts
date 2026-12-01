import { collapseLegacyIdleGapCards, groupTeammateProcess } from '@cindy/maker-shared/message-render';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { botTaskResultKey, readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import { HISTORY_GAP_SPLIT_MS } from '@cindy/maker-shared/history-gap';
import { collectBotTurnContinuations } from '@cindy/maker-shared/botTimeline';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isProjectedCallTool, isSendToSessionTool, mergeBotStartedTasks, parseSendToSessionReceipt, type MobileBotStartedTask } from './companionStartedTasks';
import type { MobileMessageRenderItem, MobileWorkGroupItem, MobileWorkChildItem } from './messageRenderModel';

function companionRowKind(item: MobileMessageRenderItem) {
  if (item.type === 'work_group') return 'process';
  if (item.type === 'message') {
    if (item.message.companion) return 'artifact';
    if (item.message.kind === 'assistant' && !item.message.systemCardType) return 'reply';
    return 'boundary';
  }
  return item.type === 'pending_send' || item.type === 'fork_origin' ? 'boundary' : 'artifact';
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

/** Display the reply's own clock above the first process row of its turn. */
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
    // A later clock must stay below any earlier clock, reply, or turn boundary.
    if (timestamp !== undefined || kind === 'reply' || kind === 'boundary') processKey = undefined;
  }
  return rows;
}

const expandWorkGroups = (items: readonly MobileMessageRenderItem[]): MobileMessageRenderItem[] =>
  items.flatMap(item => item.type === 'work_group' ? expandWorkGroups(item.children) : [item]);

/** Match Desktop: keep internal model prose in storage, with traces and work still accessible. */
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

/** Lift addressed replies without destroying the process tree or its lazy loader. */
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

/** Presentation only. The host's persisted messages and lazy history remain intact. */
export function companionConversationItems(items: readonly MobileMessageRenderItem[]): MobileMessageRenderItem[] {
  items = withoutPrivateProse(items);
  // The main timeline folds earlier background-wake seals into work groups; teammate chats
  // still show every sealed reply, so find sealed runs with tools/thinking as boundaries.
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
        // Missing history may hide the user boundary between these messages.
        // A newer final marker can only seal prose in the same loaded window.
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
    const message = item.message;
    // Failed samples remain available inside the preserved work group, never as replies.
    if (message.kind === 'assistant' && message.failedSamplingAttempt) return false;
    // Desktop drops persisted synthetic resume separators from teammate chats; only the live
    // reconnect card (still in progress) remains. The composer status carries recovery copy.
    if (message.isSyntheticTrigger && message.systemCardType === 'auto-resume') {
      return message.systemCardData?.live === true;
    }
    if (message.systemCardType) return true;
    if (message.kind === 'thinking' || message.kind === 'tool') return false;
    // Ordinary task grouping owns when prose enters the completed work fold.
    // Metadata arriving after a text delta must not hide a still-visible row.
    return true;
  });
  return visible;
}

export function companionProcessItems(items: readonly MobileMessageRenderItem[], isStreaming: boolean): MobileMessageRenderItem[] {
  const visible = companionConversationItems(items);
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
    && !item.message.isSyntheticTrigger && !item.message.systemCardType);
  const time = (item: MobileMessageRenderItem): number | null => {
    if (item.type === 'work_group') return item.startedAtMs ?? null;
    const at = 'message' in item ? Date.parse(item.message.createdAt) : 'createdAt' in item && typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : NaN;
    return Number.isFinite(at) ? at : null;
  };
  const lastCompleted = visible.findLastIndex(item => item.type === 'message' && item.message.turnCompleted === true);
  const liveItems = new Set(isStreaming ? visible.slice(Math.max(lastUser, lastCompleted) + 1) : []);
  const grouped = groupTeammateProcess(visible, {
    children: item => item.type === 'work_group' ? item.children : undefined,
    isProgress: item => item.type === 'message' && item.message.kind === 'assistant' && !item.message.systemCardType
      && !addressed.has(item) && (item.message.source.agentMeta?.assistantPhase === 'commentary'
        || (liveItems.has(item))),
    isRecovery: item => item.type === 'message' && ['auto-resume', 'context-rebuild'].includes(item.message.systemCardType ?? ''),
    start: time,
    end: item => item.type === 'work_group' && item.startedAtMs !== undefined
      ? item.startedAtMs + (item.durationMs ?? 0) : time(item),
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
  out: MobileBotStartedTask[],
): void {
  if (item.type === 'tool_group') {
    for (const tool of item.tools) {
      if (!tool.secondaryBody || !/(?:send_to_session|call_tool)$/.test(tool.label)) continue;
      const { toolName, input } = parseMessageToolUse(tool.source);
      const projected = isProjectedCallTool(toolName, input);
      if (!projected && !isSendToSessionTool(toolName, input)) continue;
      const task = parseSendToSessionReceipt(tool.secondaryBody, { requireWakeKind: projected });
      if (task) out.push(task);
    }
    return;
  }
  if (item.type === 'work_group') {
    for (const child of item.children) collectItemStartedTasks(child, out);
    return;
  }
  if (item.type === 'subagent_group') {
    for (const child of item.childItems) collectItemStartedTasks(child, out);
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
  if (item.type === 'pending_send' || item.type === 'fork_origin') return true;
  return item.type === 'message' && item.message.kind === 'user' && !item.message.systemCardType;
}

/**
 * Surfaces `send_to_session` receipts in a teammate chat onto the reply that announced them,
 * or keeps a standalone `bot_started_tasks` row when the turn has no visible reply yet
 * (mirrors Desktop `collectBotStartedTasks` + `attachBotStartedTasks`).
 */
export function attachCompanionStartedTasks(
  items: readonly MobileMessageRenderItem[],
): MobileMessageRenderItem[] {
  const output: MobileMessageRenderItem[] = [];
  let segment: MobileMessageRenderItem[] = [];
  let boundaryKey: string | null = null;

  const flush = () => {
    if (segment.length === 0) return;
    const rawTasks: MobileBotStartedTask[] = [];
    for (const entry of segment) collectItemStartedTasks(entry, rawTasks);
    const tasks = mergeBotStartedTasks(rawTasks);
    if (tasks.length === 0) {
      output.push(...segment);
    } else {
      let replyIndex = -1;
      for (let index = segment.length - 1; index >= 0; index -= 1) {
        if (isVisibleCompanionReply(segment[index]!)) {
          replyIndex = index;
          break;
        }
      }
      if (replyIndex >= 0) {
        const target = segment[replyIndex] as Extract<MobileMessageRenderItem, { type: 'message' }>;
        for (let index = 0; index < segment.length; index += 1) {
          if (index === replyIndex) {
            output.push({
              ...target,
              message: { ...target.message, botStartedTasks: tasks },
            });
          } else {
            output.push(segment[index]!);
          }
        }
      } else {
        output.push(...segment, {
          type: 'bot_started_tasks',
          key: `started-tasks-${boundaryKey ?? segment[0]!.key}`,
          tasks,
        });
      }
    }
    segment = [];
    boundaryKey = null;
  };

  for (const item of items) {
    if (isStartedTaskTurnBoundary(item)) {
      flush();
      output.push(item);
      boundaryKey = item.type === 'message'
        ? (item.message.source.clientId || item.key)
        : item.key;
      continue;
    }
    segment.push(item);
    if (isVisibleCompanionReply(item) && item.message.turnCompleted === true) {
      flush();
    }
  }
  flush();
  return output;
}
