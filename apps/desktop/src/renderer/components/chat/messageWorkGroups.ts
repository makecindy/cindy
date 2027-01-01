import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import {
  deriveAgentTaskStatus,
  isClaudeSubagentToolName,
  isSubagentResultError,
  PI_SUBAGENT_TOOL_NAME,
  SUBAGENT_BATCH_THRESHOLD,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
  type AgentTaskStatus,
  type AgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';
import { HISTORY_GAP_SPLIT_MS } from '@cindy/maker-shared/history-gap';
import {
  groupWorkRuns as groupSharedWorkRuns,
  isDeliveryProseText,
  isSteerUserRow,
  type WorkProcessFoldState,
} from '@cindy/maker-shared/message-render';
import type { SilentTurnContent } from '@cindy/maker-shared/silent-turn-fold';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import type { GeneratedFileRef } from '@/lib/generatedFiles';
import type { TurnChangeSetSummary } from '../../../shared/turnChangeSet';
import type { TodoItem } from './TodoListCard';
import type { ToolMediaItem } from './AgentActionRow';
import type { BotStartedTask, ReplyAccessPrompt } from './BotStartedTasks';

export type MessageRenderItem = {
  type: 'message';
  key: string;
  message: ChatMessage;
  pending?: true;
  hasOpenQuestion?: true;
  collapsedClientIds?: readonly string[];
};
type AgentPlanRenderItem = {
  type: 'agent_plan';
  key: string;
  todos: TodoItem[];
  sourceClientIds: string[];
  createdAt?: string;
  sealed?: true;
};
export type ToolSegmentRenderItem = {
  type: 'tool_segment';
  key: string;
  toolCalls: ChatMessage[];
  resultMap: Map<string, string>;
  resultIsErrorMap?: Map<string, boolean>;
  settledIds: Set<string>;
  resultTsMap: Map<string, number>;
};
export type AgentTaskRenderItem = {
  type: 'agent_task';
  key: string;
  toolCall?: ChatMessage;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  fallbackStatus?: 'stopped';
  durableStatus?: AgentTaskStatus;
  resultTsMs?: number;
};
export type SubagentBatchRenderItem = {
  type: 'subagent_batch';
  key: string;
  items: AgentTaskRenderItem[];
};
export type ForkOriginRenderItem = {
  type: 'fork_origin';
  key: string;
  parentSessionId: string;
  forkedAtMessageId: string;
};
type TurnChangesRenderItem = {
  type: 'turn_changes';
  key: string;
  changeSet: TurnChangeSetSummary;
};
type GeneratedFilesRenderItem = {
  type: 'generated_files';
  key: string;
  files: GeneratedFileRef[];
  turnStartMs: number | null;
  turnEndMs: number | null;
  turnSealed?: boolean;
};

export type SilentTurnsRenderItem = {
  type: 'silent_turns';
  key: string;
  turns: SilentTurnContent<RenderItem>[];
  preview: string;
};

export type WorkChildItem = ToolSegmentRenderItem | AgentTaskRenderItem | MessageRenderItem;

export type WorkGroupChildItem = WorkChildItem | WorkGroupRenderItem;

interface WorkGroupRenderItem {
  type: 'work_group';
  teammateJournal?: boolean;
  key: string;
  children: WorkGroupChildItem[];
  deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork;
  durationMs?: number;
  isStreaming: boolean;
  hasRunningTools?: boolean;
  startedAtMs?: number;
  openTail?: number;
}

export type RenderItem =
  | MessageRenderItem
  | AgentPlanRenderItem
  | ToolSegmentRenderItem
  | AgentTaskRenderItem
  | SubagentBatchRenderItem
  | ForkOriginRenderItem
  | TurnChangesRenderItem
  | GeneratedFilesRenderItem
  | {
      type: 'bot_started_tasks';
      key: string;
      tasks: BotStartedTask[];
      replyAccess?: readonly ReplyAccessPrompt[];
    }
  | {
      type: 'tool_media';
      key: string;
      items: ToolMediaItem[];
    }
  | {
      type: 'ghost_card';
      key: string;
      callId: string;
      ghostId: string;
      tool: string;
      toolCall: ChatMessage;
      settled: boolean;
      resultTsMs?: number;
      media?: ToolMediaItem[];
      html?: string;
      placement?: string;
      dataGhostPlacement?: string;
      ghostCardPlacement?: string;
    }
  | WorkGroupRenderItem
  | SilentTurnsRenderItem;

export function isCompletedAssistantMessage(message: ChatMessage): boolean {
  if (message.failedSamplingAttempt) return false;
  return (
    message.turnCompleted === true ||
    (message.role === 'assistant' && message.turnCompleted !== false && !message.isStreaming &&
      message.clientId.startsWith('schedule-result:')) ||
    (message.turnMoney?.amount ?? 0) > 0 ||
    (typeof message.turnCostUsd === 'number' && message.turnCostUsd > 0) ||
    message.turnUsageDetails !== undefined
  );
}

function isWorkChild(it: RenderItem): it is WorkChildItem {
  return (
    it.type === 'tool_segment' ||
    it.type === 'agent_task' ||
    (it.type === 'message' &&
      (it.message.role === 'thinking' ||
        (it.message.role === 'assistant' && !it.message.systemCardType)))
  );
}

export function agentTaskStatusOf(it: RenderItem): AgentTaskStatus | null {
  if (it.type !== 'agent_task') return null;
  return resolveAgentTaskItemStatus(it);
}

export function resolveAgentTaskItemStatus(it: AgentTaskRenderItem): AgentTaskStatus {
  if (isWorkflowTaskItem(it)) {
    return it.update?.status ?? it.fallbackStatus ?? (it.result ? 'completed' : 'running');
  }
  const provider =
    it.update?.provider ??
    (it.toolCall?.toolName?.startsWith('collab:')
      ? 'codex'
      : it.toolCall?.toolName === 'acp:subagent'
        ? 'acp'
        : it.toolCall?.toolName === PI_SUBAGENT_TOOL_NAME
          ? 'pi'
          : 'claude-code');
  const claudeProtocolResult =
    it.update?.taskType !== 'local_bash' &&
    (it.toolCall?.toolName !== undefined
      ? isClaudeSubagentToolName(it.toolCall.toolName)
      : provider === 'claude-code');
  return deriveAgentTaskStatus(it.update?.status ?? it.fallbackStatus, it.result, {
    persistedStatus: it.persistedStatus,
    durableStatus: it.durableStatus,
    resultIsLaunchReceipt:
      subagentSpawnReceiptName(it.toolCall?.toolName, it.toolCall?.toolInput, it.result) !==
        undefined || subagentSpawnResultIndicatesRunning(it.toolCall?.toolName, it.result, it.update?.provider),
    resultIsError: claudeProtocolResult && isSubagentResultError(it.result),
  });
}

export function isRunningAgentTask(it: RenderItem): boolean {
  return agentTaskStatusOf(it) === 'running';
}

function isWorkflowTaskItem(it: RenderItem): boolean {
  return (
    it.type === 'agent_task' &&
    (it.update?.taskType === 'local_workflow' || it.toolCall?.toolName === 'Workflow')
  );
}

function isBashTaskItem(it: RenderItem): boolean {
  return it.type === 'agent_task' && it.update?.taskType === 'local_bash';
}

function isPersistentSubagentTaskItem(it: RenderItem): boolean {
  return it.type === 'agent_task' && !it.fallbackStatus && !isWorkflowTaskItem(it) && !isBashTaskItem(it);
}

function isWorkActivityItem(it: RenderItem): it is WorkChildItem {
  return (
    !isRunningAgentTask(it) &&
    !isWorkflowTaskItem(it) &&
    !isPersistentSubagentTaskItem(it) &&
    (it.type === 'tool_segment' ||
      it.type === 'agent_task' ||
      (it.type === 'message' && (it.message.role === 'thinking' ||
        (it.message.role === 'assistant' && it.message.failedSamplingAttempt === true))))
  );
}

function isDeliveryProseItem(it: RenderItem): boolean {
  return (
    it.type === 'message' &&
    it.message.role === 'assistant' &&
    !it.message.failedSamplingAttempt &&
    !it.message.systemCardType &&
    (Boolean(it.message.images?.length || it.message.files?.length) ||
      isDeliveryProseText(it.message.content))
  );
}

export function isAssistantAnswerCandidate(it: RenderItem): it is MessageRenderItem {
  return (
    it.type === 'message' &&
    it.message.role === 'assistant' &&
    !it.message.failedSamplingAttempt &&
    !it.message.systemCardType &&
    it.message.content.trim().length > 0
  );
}

function isCompactBoundaryItem(it: RenderItem): it is MessageRenderItem {
  return (
    it.type === 'message' &&
    it.message.role === 'assistant' &&
    it.message.systemCardType === 'compact'
  );
}

function workChildClientId(it: WorkChildItem): string {
  if (it.type === 'tool_segment') return it.toolCalls[0].clientId;
  if (it.type === 'agent_task') {
    return (
      it.toolCall?.clientId ??
      it.update?.parentToolUseId ??
      it.update?.taskId ??
      (it.key.startsWith('task-update-') ? it.key.slice('task-update-'.length) : it.key)
    );
  }
  return it.message.clientId;
}

function workGroupClientId(run: WorkChildItem[]): string {
  const firstActivity = run.find((it) => it.type !== 'message' || it.message.role === 'thinking');
  return workChildClientId(firstActivity ?? run[0]);
}

export function renderItemStartMs(item: RenderItem): number | null {
  if (item.type === 'message') {
    const ms = Date.parse(item.message.createdAt ?? '');
    return Number.isFinite(ms) ? ms : null;
  }
  if (item.type === 'tool_segment') {
    const ms = Date.parse(item.toolCalls[0]?.createdAt ?? '');
    return Number.isFinite(ms) ? ms : null;
  }
  if (item.type === 'agent_task') {
    const ms = Date.parse(item.toolCall?.createdAt ?? item.update?.createdAt ?? '');
    return Number.isFinite(ms) ? ms : null;
  }
  if (item.type === 'subagent_batch') {
    for (const child of item.items) {
      const childMs = renderItemStartMs(child);
      if (childMs !== null) return childMs;
    }
  }
  if (item.type === 'agent_plan') {
    const ms = Date.parse(item.createdAt ?? '');
    return Number.isFinite(ms) ? ms : null;
  }
  if (item.type === 'ghost_card') {
    const ms = Date.parse(item.toolCall.createdAt ?? '');
    return Number.isFinite(ms) ? ms : null;
  }
  if (item.type === 'work_group') {
    for (const child of item.children) {
      const childMs = renderItemStartMs(child);
      if (childMs !== null) return childMs;
    }
  }
  return null;
}

export function renderItemEndMs(item: RenderItem): number | null {
  if (item.type === 'tool_segment') {
    let latest = Number.NEGATIVE_INFINITY;
    for (const call of item.toolCalls) {
      const callMs = Date.parse(call.createdAt ?? '');
      if (Number.isFinite(callMs)) latest = Math.max(latest, callMs);
      const resultMs = item.resultTsMap.get(call.clientId);
      if (resultMs !== undefined) latest = Math.max(latest, resultMs);
    }
    return Number.isFinite(latest) ? latest : renderItemStartMs(item);
  }
  if (item.type === 'agent_task') {
    const ms = Date.parse(
      item.update?.updatedAt ?? item.update?.createdAt ?? item.toolCall?.createdAt ?? '',
    );
    const liveEnd = Number.isFinite(ms) ? ms : renderItemStartMs(item);
    if (item.resultTsMs === undefined) return liveEnd;
    return liveEnd === null ? item.resultTsMs : Math.max(liveEnd, item.resultTsMs);
  }
  if (item.type === 'ghost_card') {
    const startMs = renderItemStartMs(item);
    if (item.resultTsMs === undefined) return startMs;
    return startMs === null ? item.resultTsMs : Math.max(startMs, item.resultTsMs);
  }
  if (item.type === 'subagent_batch') {
    let latest: number | null = null;
    for (const child of item.items) {
      const childMs = renderItemEndMs(child);
      if (childMs === null) continue;
      latest = latest === null ? childMs : Math.max(latest, childMs);
    }
    return latest;
  }
  if (item.type === 'work_group') {
    let latest: number | null = null;
    for (const child of item.children) {
      const childMs = renderItemEndMs(child);
      if (childMs === null) continue;
      latest = latest === null ? childMs : Math.max(latest, childMs);
    }
    return latest;
  }
  const startMs = renderItemStartMs(item);
  if (startMs !== null && item.type === 'message' && item.message.role === 'thinking') {
    const durationMs = item.message.thinkingDurationMs;
    const safeDurationMs =
      typeof durationMs === 'number' && Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
    return startMs + safeDurationMs;
  }
  return startMs;
}

export function messageTs(msg: ChatMessage): number | null {
  if (!msg.createdAt) return null;
  const t = new Date(msg.createdAt).getTime();
  return Number.isFinite(t) ? t : null;
}

function boundaryTs(item: RenderItem | undefined): number | null {
  if (!item || item.type !== 'message') return null;
  if (item.message.role === 'ask_user' || item.message.role === 'plan_review') return null;
  return messageTs(item.message);
}

function workRunStartTs(it: WorkChildItem): number | null {
  if (it.type === 'tool_segment') return messageTs(it.toolCalls[0]);
  if (it.type === 'agent_task') return renderItemStartMs(it);
  return messageTs(it.message);
}

function workRunFallbackEndTs(run: WorkChildItem[], endTimestamp: typeof renderItemEndMs): number | null {
  let latest: number | null = null;
  for (const item of run) {
    const ts = endTimestamp(item);
    if (ts === null) continue;
    latest = latest === null ? ts : Math.max(latest, ts);
  }
  return latest;
}

function workChildrenHaveRunningTool(children: readonly WorkGroupChildItem[]): boolean {
  for (const child of children) {
    if (child.type === 'tool_segment') {
      if (child.toolCalls.some((call) => !child.settledIds.has(call.clientId) && !child.resultMap.has(call.clientId))) {
        return true;
      }
      continue;
    }
    if (child.type === 'work_group') {
      if (child.hasRunningTools === true || workChildrenHaveRunningTool(child.children)) return true;
    }
  }
  return false;
}

function createWorkGroup(
  run: WorkChildItem[],
  nextItem: RenderItem | undefined,
  isStreaming: boolean,
  prevBoundaryTs: number | null,
  endTimestamp: typeof renderItemEndMs,
  activeTurn = false,
): Extract<RenderItem, { type: 'work_group' }> {
  const firstActivity = run.find((it) => it.type !== 'message' || it.message.role === 'thinking');
  const anchorTs = workRunStartTs(firstActivity ?? run[0]);
  const startTs =
    prevBoundaryTs !== null && (anchorTs === null || prevBoundaryTs <= anchorTs)
      ? prevBoundaryTs
      : anchorTs;
  const nextIsHiddenAsyncAnswerBoundary =
    nextItem?.type === 'message'
    && nextItem.message.isSyntheticTrigger === true
    && isAnsweredAsyncQuestionClientId(nextItem.message.clientId);
  const endTs =
    nextItem && nextItem.type === 'message' && !nextIsHiddenAsyncAnswerBoundary
      ? messageTs(nextItem.message)
      : workRunFallbackEndTs(run, endTimestamp);
  const durationMs =
    startTs !== null && endTs !== null && endTs >= startTs ? endTs - startTs : undefined;
  const hasRunningTools = activeTurn && !isStreaming && workChildrenHaveRunningTool(run);
  return {
    type: 'work_group',
    key: `work-${workGroupClientId(run)}`,
    children: run,
    durationMs,
    isStreaming,
    ...(hasRunningTools ? { hasRunningTools: true } : {}),
    ...(startTs !== null ? { startedAtMs: startTs } : {}),
  };
}

function createCompletedWorkGroup(
  run: WorkChildItem[],
  nextItem: RenderItem | undefined,
  prevBoundaryTs: number | null,
  endTimestamp: typeof renderItemEndMs,
): WorkGroupRenderItem {
  const hasAssistantText = run.some(
    (item) => item.type === 'message' && item.message.role === 'assistant' && !item.message.failedSamplingAttempt,
  );
  if (!hasAssistantText) return createWorkGroup(run, nextItem, false, prevBoundaryTs, endTimestamp);

  const children: WorkGroupChildItem[] = [];
  let activityRun: WorkChildItem[] = [];
  let innerPrevBoundaryTs = prevBoundaryTs;
  const flushActivityRun = (activityNextItem: RenderItem | undefined) => {
    if (activityRun.length === 0) return;
    children.push(createWorkGroup(activityRun, activityNextItem, false, innerPrevBoundaryTs, endTimestamp));
    activityRun = [];
  };

  for (const item of run) {
    if (isWorkActivityItem(item)) {
      activityRun.push(item);
      continue;
    }
    flushActivityRun(item);
    children.push(item);
    innerPrevBoundaryTs = boundaryTs(item);
  }
  flushActivityRun(nextItem);

  const outer = createWorkGroup(run, nextItem, false, prevBoundaryTs, endTimestamp);
  return {
    ...outer,
    key: `work-summary-${workGroupClientId(run)}`,
    children,
    isStreaming: false,
  };
}

function createProcessFold(
  children: RenderItem[],
  nextItem: RenderItem | undefined,
  prevBoundaryTs: number | null,
  state: WorkProcessFoldState,
  endTimestamp: typeof renderItemEndMs,
): WorkGroupRenderItem {
  const groupChildren = children as WorkGroupChildItem[];
  const flat = groupChildren.flatMap((child): WorkChildItem[] =>
    child.type === 'work_group' ? (child.children as WorkChildItem[]) : [child]);
  const outer = createWorkGroup(flat, nextItem, state.running, prevBoundaryTs, endTimestamp);
  const foldedCount = Math.max(0, groupChildren.length - Math.max(0, state.openTail));
  const hasRunningTools = state.activeTurn === true
    && workChildrenHaveRunningTool(groupChildren.slice(0, foldedCount));
  return {
    ...outer,
    key: `work-summary-${workGroupClientId(flat)}`,
    children: groupChildren,
    isStreaming: state.running,
    ...(hasRunningTools ? { hasRunningTools: true } : {}),
    openTail: state.openTail,
  };
}

export function batchConsecutiveSubagentTasks(
  items: RenderItem[],
  threshold = SUBAGENT_BATCH_THRESHOLD,
): RenderItem[] {
  const out: RenderItem[] = [];
  let run: AgentTaskRenderItem[] = [];
  let runEndMs: number | null = null;
  const flush = () => {
    if (run.length === 0) return;
    if (
      run.length > threshold &&
      run.some((item) => resolveAgentTaskItemStatus(item) !== 'failed')
    ) {
      out.push({
        type: 'subagent_batch',
        key: `subagent-batch-${workChildClientId(run[0])}`,
        items: run,
      });
    } else {
      out.push(...run);
    }
    run = [];
    runEndMs = null;
  };
  for (const item of items) {
    if (
      item.type === 'agent_task' &&
      isPersistentSubagentTaskItem(item) &&
      resolveAgentTaskItemStatus(item) !== 'running'
    ) {
      const startMs = renderItemStartMs(item);
      if (
        run.length > 0 &&
        runEndMs !== null &&
        startMs !== null &&
        startMs - runEndMs > HISTORY_GAP_SPLIT_MS
      ) {
        flush();
      }
      run.push(item);
      const endMs = renderItemEndMs(item);
      if (endMs !== null) {
        runEndMs = runEndMs === null ? endMs : Math.max(runEndMs, endMs);
      }
      continue;
    }
    flush();
    out.push(item);
  }
  flush();
  return out;
}

export function groupWorkRuns(
  items: RenderItem[],
  isSessionStreaming: boolean,
  historyRangeEnds?: ReadonlyMap<RenderItem, number>,
): RenderItem[] {
  const endTimestamp = historyRangeEnds ? (item: RenderItem) => {
    const end = renderItemEndMs(item);
    const rangeEnd = historyRangeEnds.get(item);
    return rangeEnd === undefined ? end : Math.max(end ?? rangeEnd, rangeEnd);
  } : renderItemEndMs;
  const grouped = groupSharedWorkRuns<RenderItem, WorkChildItem>(items, isSessionStreaming, {
    isUserBoundary: (item) => item.type === 'message' && item.message.role === 'user' && !isSteerUserRow(item.message),
    isContinuationBoundary: (item) => item.type === 'message' && isContinuationMessage(item.message),
    isAnswer: isAssistantAnswerCandidate,
    canPrependToAnswer: (item) => item.type !== 'message' || item.message.assistantPhase !== 'commentary',
    isSealedAnswer: (item) => item.type === 'message' && isCompletedAssistantMessage(item.message),
    isCompactBoundary: isCompactBoundaryItem,
    isActivity: isWorkActivityItem,
    isArchivable: (item): item is WorkChildItem =>
      !isRunningAgentTask(item) &&
      !isWorkflowTaskItem(item) &&
      !isPersistentSubagentTaskItem(item) &&
      !isDeliveryProseItem(item) &&
      isWorkChild(item),
    startTimestamp: renderItemStartMs,
    endTimestamp,
    boundaryTimestamp: boundaryTs,
    userBoundaryEnd: (item, previousEnd) => renderItemEndMs(item) ?? previousEnd,
    createGroup: (run, next, streaming, boundary, activeTurn) =>
      createWorkGroup(run, next, streaming, boundary, endTimestamp, activeTurn),
    createCompletedGroup: (run, next, boundary) => createCompletedWorkGroup(run, next, boundary, endTimestamp),
    createProcessFold: (children, next, boundary, state) => createProcessFold(children, next, boundary, state, endTimestamp),
  });
  return batchConsecutiveSubagentTasks(grouped);
}
