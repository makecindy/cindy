import { hasRichAnswer, richAnswerMediaSources } from './richAnswer';
import { groupWorkRuns, type WorkProcessFoldState } from './workRunGrouping.js';
import { isContinuationMessage } from './syntheticTrigger.js';
import { isAnsweredAsyncQuestionClientId } from './interaction.js';
import { isAgentTaskToolCall } from './messageNormalize.js';
export { collapseLegacyIdleGapCards, groupWorkRuns, groupTeammateProcess, type WorkProcessFoldState, type WorkRunGroupingAdapter } from './workRunGrouping.js';
import {
  type AgentTaskTerminalStatus,
  type AgentTaskUpdate,
  deriveAgentTaskStatus,
  findAgentTaskUpdate,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
} from './agentTask';
import { HISTORY_GAP_SPLIT_MS } from './historyGap';
import type { HistoryWorkSummary } from './historyView.js';

export interface MessageRenderSourceMessageLike {
  id?: string | null;
  clientId?: string | null;
  role?: string | null;
  content?: unknown;
  createdAt?: string;
  planUpdatedAtMs?: number;
  toolName?: string | null;
  toolInput?: unknown;
  toolUseId?: string | null;
  parentToolUseId?: string | null;
  agentMeta?: Record<string, unknown> | null;
  isSyntheticTrigger?: boolean;
  automationOrigin?: unknown;
  turnCompleted?: boolean;
  terminalPlanSnapshot?: boolean;
  terminalPlanAtMs?: number;
  delivery?: string | null;
}

export type MessageRenderNormalizedMessageKind =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'thinking'
  | 'ask_user'
  | 'plan_review'
  | 'system';

export interface MessageRenderToolMediaLike {
  kind: string;
  url: string;
  title?: string;
}

export interface MessageRenderNormalizedMessage<
  TSource extends MessageRenderSourceMessageLike = MessageRenderSourceMessageLike,
> {
  key: string;
  source: TSource;
  kind: MessageRenderNormalizedMessageKind;
  label: string;
  body: string;
  secondaryBody?: string;
  toolResultIsError?: boolean;
  createdAt: string;
  isStreaming?: boolean;
  toolSettled?: boolean;
  settledAt?: string;
  agentTaskStatus?: AgentTaskTerminalStatus;
  observedThinking?: string | null;
  turnCompleted?: boolean;
  failedSamplingAttempt?: boolean;
  media?: readonly MessageRenderToolMediaLike[];
  files?: readonly import('./payloadSummary.js').PayloadToolFile[];
  cardIds?: readonly string[];
  turnEndCardIds?: readonly string[];
}

export interface MessageRenderOptions {
  isSessionStreaming?: boolean;
  renderOrphanTaskUpdates?: boolean;
  partialWorkBySourceId?: ReadonlyMap<string, HistoryWorkSummary>;
}

export interface MessageRenderTodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

export interface MessageRenderMessageItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'message';
  key: string;
  message: TMessage;
  collapsedClientIds?: readonly string[];
}

export interface MessageRenderThinkingItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'thinking';
  key: string;
  message: TMessage;
  durationMs?: number;
  redacted: boolean;
}

export interface MessageRenderToolGroupItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'tool_group';
  key: string;
  tools: TMessage[];
}

export interface MessageRenderTodoCardItem {
  type: 'todo';
  key: string;
  todos: MessageRenderTodoItem[];
  createdAt: string;
  isStreaming?: boolean;
}

export interface MessageRenderToolMediaItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'tool_media';
  key: string;
  tools: TMessage[];
}

export interface MessageRenderAgentTaskItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'agent_task';
  key: string;
  toolCall?: TMessage;
  update?: AgentTaskUpdate;
  createdAt: string;
}

export type MessageRenderWorkChildItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> =
  | MessageRenderThinkingItem<TMessage>
  | MessageRenderToolGroupItem<TMessage>
  | MessageRenderTodoCardItem
  | MessageRenderAgentTaskItem<TMessage>
  | MessageRenderMessageItem<TMessage>
  | MessageRenderWorkGroupItem<TMessage>;

export interface MessageRenderWorkGroupItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> {
  type: 'work_group';
  teammateJournal?: boolean;
  key: string;
  children: MessageRenderWorkChildItem<TMessage>[];
  deferred?: import('./historyView.js').DeferredHistoryWork;
  durationMs?: number;
  isStreaming?: boolean;
  hasRunningTools?: boolean;
  startedAtMs?: number;
  openTail?: number;
}

export type MessageRenderItem<
  TMessage extends MessageRenderNormalizedMessage = MessageRenderNormalizedMessage,
> =
  | MessageRenderMessageItem<TMessage>
  | MessageRenderThinkingItem<TMessage>
  | MessageRenderToolGroupItem<TMessage>
  | MessageRenderToolMediaItem<TMessage>
  | MessageRenderTodoCardItem
  | MessageRenderAgentTaskItem<TMessage>
  | MessageRenderWorkGroupItem<TMessage>;

export type MessageRenderTodoSource = 'todo' | 'codex' | 'task';

export interface MessageRenderTodoInsertion {
  key: string;
  todos: MessageRenderTodoItem[];
  sourceClientIds: string[];
  createdAt?: string;
  updatedAtMs?: number;
  source: MessageRenderTodoSource;
  sealed?: boolean;
  sealedAtMs?: number;
  turnFailed?: boolean;
}

export interface MessageRenderLatestTodoState {
  insertion: MessageRenderTodoInsertion | null;
  hasPlanEvent: boolean;
  isResolved: boolean;
  latestPlanIndex: number;
  latestInsertionIndex: number;
}

export interface MessageRenderTodoGroupingOptions {
  keyPrefix?: string;
  taskHistoryMayBeIncomplete?: boolean;
}

const TASK_PLAN_TOOL_NAMES = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

export function buildMessageRenderItems<
  TMessage extends MessageRenderNormalizedMessage,
>(
  messages: readonly TMessage[],
  options: MessageRenderOptions = {},
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>,
): MessageRenderItem<TMessage>[] {
  return groupMessageWorkRuns(
    buildLinearItems(
      messages,
      taskUpdates,
      options.renderOrphanTaskUpdates ?? (options.isSessionStreaming === true),
    ),
    options.isSessionStreaming === true,
    options.partialWorkBySourceId,
  );
}

function buildLinearItems<
  TMessage extends MessageRenderNormalizedMessage,
>(
  messages: readonly TMessage[],
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>,
  includeOrphanTaskUpdates = false,
): MessageRenderItem<TMessage>[] {
  const sourceMessages = messages.map((message) => message.source);
  const inlineMediaByMessage = new Map<TMessage, Set<string>>();
  let inlineMedia = new Set<string>();
  for (const message of messages) {
    if (message.kind === 'user' && isPlanUserBoundary({ ...message.source, role: 'user' })) {
      inlineMedia = new Set<string>();
    }
    inlineMediaByMessage.set(message, inlineMedia);
    if (message.kind === 'assistant' && !message.isStreaming && !message.failedSamplingAttempt) {
      for (const url of richAnswerMediaSources(message.body)) inlineMedia.add(url);
    }
  }
  const todoInsertAt = findMessageTodoInsertions(sourceMessages);
  const agentPlanToolUseIds = collectAgentPlanToolUseIds(sourceMessages);
  const items: MessageRenderItem<TMessage>[] = [];
  const renderedTaskKeys = new Set<string>();
  let pendingTools: TMessage[] = [];
  let pendingToolsEndMs: number | null = null;
  const notePendingToolEnd = (ms: number | null) => {
    if (ms === null) return;
    pendingToolsEndMs = pendingToolsEndMs === null ? ms : Math.max(pendingToolsEndMs, ms);
  };

  let pendingTurnEndTools: TMessage[] = [];
  const flushTurnEndCards = () => {
    if (pendingTurnEndTools.length === 0) return;
    const files = pendingTurnEndTools.flatMap(tool => tool.files ?? []);
    const distinct = new Map<string, typeof files[number]>();
    for (const file of [...files.filter(f => f.delivery === 'explicit'), ...files.filter(f => f.delivery !== 'explicit')]) {
      if (!distinct.has(file.url)) distinct.set(file.url, file);
    }
    if (files.length) pendingTurnEndTools = pendingTurnEndTools.map((tool, index) => ({
      ...tool, files: index === 0 ? [...distinct.values()] : [],
    }));
    items.push({
      type: 'tool_media',
      key: `turn-end-media-${messageClientId(pendingTurnEndTools[0])}`,
      tools: pendingTurnEndTools,
    });
    pendingTurnEndTools = [];
  };
  const flushTools = () => {
    pendingToolsEndMs = null;
    if (pendingTools.length === 0) return;
    items.push({
      type: 'tool_group',
      key: `tools-${messageClientId(pendingTools[0])}`,
      tools: pendingTools,
    });
    const mediaTools = pendingTools.map((tool) => {
      const urls = inlineMediaByMessage.get(tool);
      const files = tool.files?.filter(file => file.delivery);
      if (files?.length) {
        pendingTurnEndTools.push({ ...tool, media: [], files, cardIds: [] });
        tool = { ...tool, files: tool.files?.filter(file => !file.delivery) };
      }
      const turnEnd = tool.turnEndCardIds?.length ? new Set(tool.turnEndCardIds) : undefined;
      if (turnEnd && tool.cardIds?.some((id) => turnEnd.has(id))) {
        pendingTurnEndTools.push({ ...tool, media: [], files: [], cardIds: tool.cardIds.filter((id) => turnEnd.has(id)) });
        tool = { ...tool, cardIds: tool.cardIds.filter((id) => !turnEnd.has(id)) };
      }
      if (!urls?.size || !tool.media?.some(media => urls.has(media.url))) return tool;
      return { ...tool, media: tool.media.filter(media => !urls.has(media.url)) };
    }).filter((tool) => (tool.media?.length ?? 0) > 0 || (tool.files?.length ?? 0) > 0 || (tool.cardIds?.length ?? 0) > 0);
    if (dedupeToolMediaByUrl(mediaTools.flatMap((tool) => tool.media ?? [])).length > 0
      || mediaTools.some((tool) => (tool.files?.length ?? 0) > 0 || (tool.cardIds?.length ?? 0) > 0)) {
      items.push({
        type: 'tool_media',
        key: `media-${messageClientId(pendingTools[0])}`,
        tools: mediaTools,
      });
    }
    pendingTools = [];
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.kind === 'tool') {
      if (isAgentPlanToolResult(message.source, agentPlanToolUseIds)) {
        continue;
      }
      const toolName = toolNameOf(message.source);
      const toolUseId = message.source.toolUseId ?? null;
      const clientId = message.source.clientId ?? message.source.id ?? null;
      const update = findAgentTaskUpdate(taskUpdates, toolUseId, clientId);
      if (isAgentTaskToolCall(toolName, message.source, update)) {
        flushTools();
        const linkKey = toolUseId ?? clientId ?? messageClientId(message);
        renderedTaskKeys.add(linkKey);
        if (update?.taskId) renderedTaskKeys.add(update.taskId);
        if (update?.parentToolUseId) renderedTaskKeys.add(update.parentToolUseId);
        items.push({
          type: 'agent_task',
          key: `task-${linkKey}`,
          toolCall: message,
          update,
          createdAt: message.createdAt,
        });
        continue;
      }
      if (isAgentPlanToolName(toolName)) {
        const insertion = todoInsertAt.get(index);
        if (insertion) {
          flushTools();
          items.push({
            type: 'todo',
            key: insertion.key,
            todos: insertion.todos,
            createdAt: message.createdAt,
            isStreaming: false,
          });
        }
        continue;
      }
      const callMs = parseTimestampMs(message.createdAt);
      if (
        pendingTools.length > 0
        && pendingToolsEndMs !== null
        && callMs !== null
        && callMs - pendingToolsEndMs > HISTORY_GAP_SPLIT_MS
      ) {
        flushTools();
      }
      pendingTools.push(message);
      notePendingToolEnd(callMs);
      notePendingToolEnd(parseTimestampMs(message.settledAt));
      continue;
    }

    flushTools();
    if (message.kind === 'user' && !isSteerUserRow(message.source)) flushTurnEndCards();
    if (message.kind === 'thinking') {
      const thinking = parseThinking(message.source);
      items.push({
        type: 'thinking',
        key: `thinking-${messageClientId(message)}`,
        message,
        durationMs: thinking.durationMs,
        redacted: thinking.redacted,
      });
      continue;
    }

    items.push({
      type: 'message',
      key: `message-${messageClientId(message)}`,
      message,
    });
  }
  flushTools();
  flushTurnEndCards();
  if (includeOrphanTaskUpdates) {
    appendOrphanAgentTasks(items, taskUpdates, renderedTaskKeys);
  }
  return items;
}

function appendOrphanAgentTasks<
  TMessage extends MessageRenderNormalizedMessage,
>(
  items: MessageRenderItem<TMessage>[],
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  renderedTaskKeys: ReadonlySet<string>,
): void {
  if (!taskUpdates) return;
  const seenTaskIds = new Set<string>();
  for (const update of taskUpdates.values()) {
    const primaryKey = update.parentToolUseId ?? update.taskId;
    if (
      seenTaskIds.has(update.taskId)
      || renderedTaskKeys.has(primaryKey)
      || renderedTaskKeys.has(update.taskId)
    ) {
      continue;
    }
    seenTaskIds.add(update.taskId);
    items.push({
      type: 'agent_task',
      key: `task-update-${primaryKey}`,
      update,
      createdAt: update.updatedAt ?? update.createdAt ?? '',
    });
  }
}

export function dedupeToolMediaByUrl<TMedia extends MessageRenderToolMediaLike>(
  media: readonly TMedia[],
): TMedia[] {
  const seen = new Set<string>();
  const out: TMedia[] = [];
  for (const item of media) {
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

function isSyntheticUserRow(message: MessageRenderSourceMessageLike): boolean {
  if (isHookUserRow(message)) return false;
  const meta = message.agentMeta;
  return (
    message.isSyntheticTrigger === true ||
    (message.automationOrigin !== undefined && message.automationOrigin !== null) ||
    meta?.autoResume === true ||
    (meta?.origin !== undefined && meta?.origin !== null) ||
    isSteerUserRow(message) ||
    hasSubagentParent(message)
  );
}

export function isPlanUserBoundary(message: MessageRenderSourceMessageLike): boolean {
  return message.role === 'user' && !isSyntheticUserRow(message);
}

function isHookUserRow(message: MessageRenderSourceMessageLike): boolean {
  const hookSource =
    (message as Record<string, unknown>).hookSource ??
    message.agentMeta?.hookSource;
  return hookSource !== undefined && hookSource !== null;
}

export function hasSubagentParent(message: MessageRenderSourceMessageLike): boolean {
  const explicit =
    message.parentToolUseId ??
    message.agentMeta?.parentToolUseId ??
    message.agentMeta?.parent_tool_use_id;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return isSubagentParentId(explicit) || !looksLikeLegacyTranscriptUuid(explicit);
  }
  const nested = (message as { source?: { agentMeta?: Record<string, unknown> | null } }).source;
  for (const candidate of [message.agentMeta?.parentUuid, nested?.agentMeta?.parentUuid]) {
    if (typeof candidate === 'string' && isSubagentParentId(candidate)) return true;
  }
  return false;
}

const SUBAGENT_PARENT_ID_RE = /^(?:(?:toolu|call)[_-]|chatcmpl-tool-)/iu;
const COMPAT_TOOL_USE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*_x*\d+(?:_dup\d+)?$/u;

export function isSubagentParentToolUseId(value: string): boolean {
  return isSubagentParentId(value);
}

export function isSubagentInternalMessage(message: Pick<MessageRenderSourceMessageLike, 'parentToolUseId'>): boolean {
  const parent = message.parentToolUseId;
  return typeof parent === 'string' && isSubagentParentToolUseId(parent);
}

function isSubagentParentId(value: string): boolean {
  const trimmed = value.trim();
  return SUBAGENT_PARENT_ID_RE.test(trimmed) || COMPAT_TOOL_USE_ID_RE.test(trimmed);
}

function looksLikeLegacyTranscriptUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value.trim());
}

export function findMessageTodoInsertions<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  options: MessageRenderTodoGroupingOptions = {},
): Map<number, MessageRenderTodoInsertion> {
  const resultByToolUseId = buildToolResultLookup(messages);
  const insertions = groupMessageTodos(messages, resultByToolUseId, options.keyPrefix);
  if (!options.taskHistoryMayBeIncomplete) return insertions;

  let lastTaskIndex = -1;
  for (const [index, insertion] of insertions) {
    if (insertion.source === 'task') lastTaskIndex = Math.max(lastTaskIndex, index);
  }
  if (lastTaskIndex >= 0) {
    const overlapping = taskCardsWithLaterPlanEvents(messages, insertions, lastTaskIndex);
    scanTaskPlanWindows(messages, resultByToolUseId, lastTaskIndex, true, (index, resolved) => {
      if (overlapping.has(index)) {
        const window = messages.slice(0, index + 1);
        const ids = collectAgentPlanToolUseIds(window);
        for (let i = index + 1; i < messages.length; i++) {
          if (isAgentPlanToolResult(messages[i], ids)) window.push(messages[i]);
        }
        const state = getLatestMessageTodoState(window, options);
        resolved = state.isResolved && state.latestInsertionIndex === index;
      }
      if (!resolved) insertions.delete(index);
    });
  }
  return insertions;
}

function taskCardsWithLaterPlanEvents(
  messages: readonly MessageRenderSourceMessageLike[],
  insertions: ReadonlyMap<number, MessageRenderTodoInsertion>,
  lastTaskIndex: number,
): Set<number> {
  const lastEventById = new Map<string, number>();
  const overlapping = new Set<number>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isToolResultSource(message) || !isAgentPlanToolName(toolNameOf(message))) continue;
    const id = toolUseIdOf(message);
    if (id) lastEventById.set(id, index);
  }
  if (lastEventById.size === 0) return overlapping;
  let lastEvent = -1;
  for (let index = 0; index <= lastTaskIndex; index++) {
    const message = messages[index];
    if (isAgentPlanToolName(toolNameOf(message))) {
      lastEvent = Math.max(lastEvent, lastEventById.get(toolUseIdOf(message) ?? '') ?? -1);
    }
    if (lastEvent > index && insertions.get(index)?.source === 'task') overlapping.add(index);
  }
  return overlapping;
}

function groupMessageTodos<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  resultByToolUseId: ReadonlyMap<string, string>,
  keyPrefix = 'todo',
): Map<number, MessageRenderTodoInsertion> {
  const sessions: Array<{
    todos: MessageRenderTodoItem[];
    sourceClientIds: string[];
    firstIndex: number;
    lastIndex: number;
    source: MessageRenderTodoSource;
    userBoundaryIndex: number;
  }> = [];
  const lastSessionBySource = new Map<MessageRenderTodoSource, (typeof sessions)[number]>();
  const taskState = new Map<string, MessageRenderTodoItem>();
  let lastUserIndex = -1;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'user') {
      if (isPlanUserBoundary(message)) lastUserIndex = index;
      continue;
    }
    const source = agentPlanSource(toolNameOf(message));
    if (!source) continue;
    if (hasSubagentParent(message)) continue;

    const resultText = resultByToolUseId.get(toolUseIdOf(message) ?? '');
    const previous = lastSessionBySource.get(source);
    const previousAllDone = previous?.todos.every((todo) => todo.status === 'completed');
    const continuesCompletedTaskSession =
      source === 'task'
      && Boolean(previousAllDone)
      && taskToolTargetsExistingTask(message, resultText, taskState);
    const previousSealed =
      Boolean(previous) && planRowSealOf(messages[previous!.lastIndex]).sealed;
    const crossesUserBoundary =
      Boolean(previous)
      && lastUserIndex > (previous?.userBoundaryIndex ?? -1)
      && !(source === 'task' && taskToolTargetsExistingTask(message, resultText, taskState));
    const startsNewSession =
      !previous
      || previousSealed
      || crossesUserBoundary
      || (Boolean(previousAllDone) && !continuesCompletedTaskSession);
    if (source === 'task' && startsNewSession) {
      taskState.clear();
    }

    const parsed =
      extractPlanTodos(toolNameOf(message), toolInputOf(message))
      ?? applyTaskPlanTool(
        taskState,
        message,
        resultText,
      );
    if (!parsed) continue;

    if (!startsNewSession && previous) {
      previous.todos = parsed;
      previous.sourceClientIds.push(sourceClientId(message));
      previous.lastIndex = index;
    } else {
      const session = {
        todos: parsed,
        sourceClientIds: [sourceClientId(message)],
        firstIndex: index,
        lastIndex: index,
        source,
        userBoundaryIndex: lastUserIndex,
      };
      sessions.push(session);
      lastSessionBySource.set(source, session);
    }
  }

  const out = new Map<number, MessageRenderTodoInsertion>();
  for (const session of sessions) {
    const first = messages[session.firstIndex];
    const lastRow = messages[session.lastIndex];
    const seal = planRowSealOf(lastRow);
    out.set(session.lastIndex, {
      key: `${keyPrefix}-${sourceClientId(first)}`,
      todos: session.todos,
      sourceClientIds: session.sourceClientIds,
      createdAt: lastRow?.createdAt,
      updatedAtMs: lastRow?.planUpdatedAtMs,
      source: session.source,
      ...(seal.sealed
        ? {
            sealed: true,
            ...(typeof seal.sealedAtMs === 'number' ? { sealedAtMs: seal.sealedAtMs } : {}),
          }
        : {}),
      ...(planRowTurnFailed(lastRow) ? { turnFailed: true } : {}),
    });
  }
  return out;
}

export function findLatestMessageTodoInsertion<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  options: MessageRenderTodoGroupingOptions = {},
): MessageRenderTodoInsertion | null {
  return getLatestMessageTodoState(messages, options).insertion;
}

export interface LivePlanTracker {
  seedFromMessages(messages: readonly MessageRenderSourceMessageLike[]): void;
  applyToolUse(toolName: string, input: unknown, toolUseId?: string): boolean;
  applyToolResult(toolUseId: string | undefined, resultText: string): boolean;
  applyTerminalSnapshot(plan: unknown): boolean;
  getPlan(): MessageRenderTodoItem[] | null;
}

function sameTodoItems(
  left: readonly MessageRenderTodoItem[] | null,
  right: readonly MessageRenderTodoItem[] | null,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.content !== b.content || a.status !== b.status || a.activeForm !== b.activeForm) {
      return false;
    }
  }
  return true;
}

export function createLivePlanTracker(): LivePlanTracker {
  const messages: MessageRenderSourceMessageLike[] = [];
  const trackedTaskToolUseIds = new Set<string>();
  let currentTurnStartIndex = 0;
  let hasCurrentTurnPlanEvent = false;
  let currentTodos: MessageRenderTodoItem[] | null = null;
  let sequence = 0;
  let seededHistory = false;

  const recompute = (): boolean => {
    if (!hasCurrentTurnPlanEvent) return false;
    const state = getLatestMessageTodoState(messages);
    const next = state.insertion && state.insertion.todos.length > 0
      ? state.insertion.todos.map((item) => ({ ...item }))
      : null;
    if (sameTodoItems(currentTodos, next)) return false;
    currentTodos = next;
    return true;
  };

  const applyToolUse = (toolName: string, input: unknown, toolUseId?: string): boolean => {
    if (!isAgentPlanToolName(toolName)) return false;
    hasCurrentTurnPlanEvent = true;
    const normalizedToolUseId =
      typeof toolUseId === 'string' && toolUseId.length > 0 ? toolUseId : undefined;
    const isTaskTool = TASK_PLAN_TOOL_NAMES.has(toolName);
    if (isTaskTool && normalizedToolUseId) {
      trackedTaskToolUseIds.add(normalizedToolUseId);
    }
    const nextMessage: MessageRenderSourceMessageLike = {
      clientId: `live-plan-use-${++sequence}`,
      role: 'tool_use',
      toolName,
      toolInput: input,
      ...(normalizedToolUseId ? { toolUseId: normalizedToolUseId } : {}),
    };
    const lastIndex = messages.length - 1;
    const lastMessage = lastIndex >= currentTurnStartIndex ? messages[lastIndex] : undefined;
    if (
      !isTaskTool &&
      lastMessage &&
      lastMessage.role === 'tool_use' &&
      toolNameOf(lastMessage) === toolName
    ) {
      messages[lastIndex] = nextMessage;
    } else {
      messages.push(nextMessage);
    }
    return recompute();
  };

  return {
    seedFromMessages(history: readonly MessageRenderSourceMessageLike[]): void {
      if (seededHistory) return;
      const liveTail = messages.slice(currentTurnStartIndex);
      const livePlanToolUseIds = collectAgentPlanToolUseIds(liveTail);
      const firstLiveIndex = history.findIndex(message =>
        message.role === 'tool_use' &&
        !hasSubagentParent(message) &&
        livePlanToolUseIds.has(toolUseIdOf(message) ?? ''),
      );
      const historyEnd = firstLiveIndex < 0 ? history.length : firstLiveIndex;
      const planToolUseIds = collectAgentPlanToolUseIds(history.slice(0, historyEnd));
      for (const toolUseId of trackedTaskToolUseIds) planToolUseIds.add(toolUseId);
      let keptAnyPlan = false;
      const seeded: MessageRenderSourceMessageLike[] = [];
      for (const [index, message] of history.entries()) {
        if (isAgentPlanToolResult(message, planToolUseIds) && !hasSubagentParent(message)) {
          seeded.push(message);
          keptAnyPlan = true;
          continue;
        }
        if (index >= historyEnd) continue;
        if (isPlanUserBoundary(message)) {
          seeded.push(message);
          continue;
        }
        if (isAgentPlanToolName(toolNameOf(message)) && !hasSubagentParent(message)) {
          seeded.push(message);
          keptAnyPlan = true;
        }
      }
      if (!keptAnyPlan) {
        return;
      }
      messages.length = 0;
      messages.push(...seeded, {
        clientId: 'live-plan-turn-boundary',
        role: 'user',
        content: 'turn',
      }, ...liveTail);
      currentTurnStartIndex = seeded.length + 1;
      seededHistory = true;
      recompute();
    },

    applyToolUse,

    applyToolResult(toolUseId: string | undefined, resultText: string): boolean {
      if (!toolUseId || !trackedTaskToolUseIds.has(toolUseId)) return false;
      messages.push({
        clientId: `live-plan-result-${++sequence}`,
        role: 'tool_result',
        toolUseId,
        content: { toolUseId, result: resultText },
      });
      return recompute();
    },

    applyTerminalSnapshot(plan: unknown): boolean {
      if (!Array.isArray(plan)) return false;
      if (plan.length === 0 && !hasCurrentTurnPlanEvent) return false;
      return applyToolUse('update_plan', { plan });
    },

    getPlan(): MessageRenderTodoItem[] | null {
      if (!hasCurrentTurnPlanEvent || !currentTodos || currentTodos.length === 0) return null;
      return currentTodos.map((item) => ({ ...item }));
    },
  };
}

export function getLatestMessageTodoState<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  options: MessageRenderTodoGroupingOptions = {},
): MessageRenderLatestTodoState {
  let latestPlanIndex = -1;
  let latestPlanMessage: TMessage | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isAgentPlanToolName(toolNameOf(message))) continue;
    if (hasSubagentParent(message)) continue;
    latestPlanIndex = index;
    latestPlanMessage = message;
  }

  let latest: MessageRenderTodoInsertion | null = null;
  let latestIndex = -1;
  const resultByToolUseId = buildToolResultLookup(messages);
  for (const [index, insertion] of groupMessageTodos(messages, resultByToolUseId, options.keyPrefix)) {
    if (index > latestIndex) {
      latestIndex = index;
      latest = insertion;
    }
  }
  const hasPlanEvent = latestPlanIndex >= 0;
  const latestTaskWindowResolved =
    latestPlanMessage === null ||
    agentPlanSource(toolNameOf(latestPlanMessage)) !== 'task' ||
    scanTaskPlanWindows(
      messages,
      resultByToolUseId,
      latestPlanIndex,
      options.taskHistoryMayBeIncomplete === true,
    );
  const insertionBelongsToLatestEvent =
    latestIndex === latestPlanIndex && latestTaskWindowResolved;
  const latestEventClearsPlan =
    latestPlanMessage !== null &&
    (isExplicitPlanClearEvent(latestPlanMessage) ||
      latestTaskEventClearsPlan(messages, resultByToolUseId, latestPlanIndex));
  return {
    insertion: insertionBelongsToLatestEvent ? latest : null,
    hasPlanEvent,
    isResolved:
      !hasPlanEvent ||
      insertionBelongsToLatestEvent ||
      (latestTaskWindowResolved && latestEventClearsPlan),
    latestPlanIndex,
    latestInsertionIndex: latestIndex,
  };
}

export interface CodexPlanSnapshotApplyResult<
  TMessage extends MessageRenderSourceMessageLike,
> {
  messages: readonly TMessage[];
  changed: boolean;
  toolUseId: string | null;
}

export function readAcpPlanTerminal(event: { source?: unknown; type?: unknown; data?: unknown; turnScope?: unknown }) {
  if (event.source != null || event.turnScope === 'background') return null;
  const data = readRecord(event.data);
  const turnId = data?.acpPlanTurnId;
  if (typeof turnId !== 'string' || !turnId) return null;
  if (event.type !== 'done' && !(event.type === 'error' && data?.isTerminal === true)) return null;
  const completed = event.type === 'done' && data?.stopReason === 'end_turn' && data.cancelled !== true;
  return { turnId, status: completed ? 'completed' as const : 'interrupted' as const };
}

export function applyCodexPlanSnapshotOnDone<
  TMessage extends MessageRenderSourceMessageLike,
>(
  messages: readonly TMessage[],
  snapshot: unknown,
  turnId?: string | null,
  terminalStatus?: unknown,
  planUpdatedAtMs?: number,
  cancelled?: boolean,
  preserveTerminalStamp = false,
): CodexPlanSnapshotApplyResult<TMessage> {
  const authoritativeSnapshot = Array.isArray(snapshot) ? snapshot : null;
  const isSuccessfulTerminal = terminalStatus === 'completed' && cancelled !== true;
  const sealsTurn = isSuccessfulTerminal && Boolean(turnId);
  const stampsFailed = Boolean(turnId) && terminalStatus !== undefined && !isSuccessfulTerminal;
  if (!authoritativeSnapshot && !sealsTurn && !stampsFailed) {
    return { messages, changed: false, toolUseId: null };
  }
  const expectedToolUseId = turnId ? `plan:${turnId}` : null;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'tool_use' || toolNameOf(message) !== 'update_plan') continue;
    const content = readRecord(message.content);
    const contentToolUseId = typeof content?.toolUseId === 'string' ? content.toolUseId : null;
    const toolUseId = message.toolUseId ?? contentToolUseId;
    if (expectedToolUseId && toolUseId !== expectedToolUseId) continue;

    const input = readRecord(toolInputOf(message));
    if (!Array.isArray(input?.plan)) continue;

    if (preserveTerminalStamp && (
      message.terminalPlanSnapshot === true || message.turnCompleted === false ||
      content?.terminalPlanSnapshot === true || content?.turnCompleted === false
    )) return { messages, changed: false, toolUseId };

    const nextPlan = authoritativeSnapshot ?? input.plan;
    const planChanged =
      authoritativeSnapshot !== null && !samePlanSnapshot(input.plan, authoritativeSnapshot);
    const sealChanged = sealsTurn && message.terminalPlanSnapshot !== true;
    const failChanged =
      stampsFailed && message.terminalPlanSnapshot !== true && message.turnCompleted !== false;
    if (!planChanged && !sealChanged && !failChanged) {
      return { messages, changed: false, toolUseId };
    }

    const lifecycleStamp = {
      ...(sealsTurn
        ? {
            terminalPlanSnapshot: true,
            ...(typeof planUpdatedAtMs === 'number' && Number.isFinite(planUpdatedAtMs)
              ? { terminalPlanAtMs: planUpdatedAtMs }
              : {}),
          }
        : {}),
      ...(failChanged ? { turnCompleted: false } : {}),
    };
    const next = [...messages];
    next[index] = {
      ...message,
      ...lifecycleStamp,
      ...(typeof planUpdatedAtMs === 'number' && Number.isFinite(planUpdatedAtMs)
        ? { planUpdatedAtMs }
        : {}),
      ...(message.toolInput !== undefined
        ? { toolInput: { ...input, plan: nextPlan } }
        : {}),
      ...(content
        ? { content: { ...content, input: { ...input, plan: nextPlan }, ...lifecycleStamp } }
        : {}),
    };
    return { messages: next, changed: true, toolUseId };
  }
  return { messages, changed: false, toolUseId: null };
}

export function isSteerUserRow(message: { delivery?: string | null; agentMeta?: object | null }): boolean {
  return message.delivery === 'steer'
    || (message.agentMeta as { delivery?: unknown } | null)?.delivery === 'steer';
}

export function markCodexPlanTurnFailed<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
): { messages: readonly TMessage[]; changed: boolean; toolUseId: string | null } {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isPlanUserBoundary(message)) break;
    if (message.role !== 'tool_use' || toolNameOf(message) !== 'update_plan') continue;
    if (planRowSealOf(message).sealed || planRowTurnFailed(message)) {
      return { messages, changed: false, toolUseId: null };
    }
    const next = [...messages];
    const content = readRecord(message.content);
    next[index] = {
      ...message,
      turnCompleted: false,
      ...(content ? { content: { ...content, turnCompleted: false } } : {}),
    };
    return { messages: next, changed: true, toolUseId: toolUseIdOf(message) ?? null };
  }
  return { messages, changed: false, toolUseId: null };
}

function samePlanSnapshot(left: unknown[], right: unknown[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function isAgentPlanToolName(toolName: string | undefined): boolean {
  return toolName === 'TodoWrite' || toolName === 'update_plan' || Boolean(toolName && TASK_PLAN_TOOL_NAMES.has(toolName));
}

export function extractPlanTodos(toolName: string | undefined, toolInput: unknown): MessageRenderTodoItem[] | null {
  if (toolName === 'TodoWrite') return extractTodos(toolInput);
  if (toolName !== 'update_plan') return null;

  const input = readRecord(toolInput);
  const structured = extractStructuredPlanItems(input?.items) ?? extractStructuredPlanItems(input?.plan);
  if (structured) return structured;

  const text = typeof input?.text === 'string' ? input.text : '';
  if (!text.trim()) return null;

  const items = text
    .split(/\r?\n/)
    .map(normalizePlanLine)
    .filter(Boolean);

  if (items.length === 0) return null;
  return items.map((content, index) => ({
    content,
    status: index === 0 ? 'in_progress' : 'pending',
  }));
}

export function extractTodos(toolInput: unknown): MessageRenderTodoItem[] | null {
  const input = readRecord(toolInput);
  const todos = input?.todos;
  if (!Array.isArray(todos) || todos.length === 0) return null;

  const out = todos
    .map((item): MessageRenderTodoItem | null => {
      const record = readRecord(item);
      if (!record) return null;
      return {
        content: typeof record.content === 'string' ? record.content : String(record.content ?? ''),
        status: normalizeTodoStatus(record.status) ?? 'pending',
        activeForm: typeof record.activeForm === 'string' ? record.activeForm : undefined,
      };
    })
    .filter((item): item is MessageRenderTodoItem => item !== null);
  return out.length > 0 ? out : null;
}

function isExplicitPlanClearEvent(message: MessageRenderSourceMessageLike): boolean {
  const toolName = toolNameOf(message);
  const input = readRecord(toolInputOf(message));
  if (toolName === 'TodoWrite') return Array.isArray(input?.todos) && input.todos.length === 0;
  if (toolName === 'update_plan') {
    return (
      (Array.isArray(input?.items) && input.items.length === 0) ||
      (Array.isArray(input?.plan) && input.plan.length === 0) ||
      (typeof input?.text === 'string' && input.text.trim().length === 0) ||
      (input !== null && Object.keys(input).length === 0)
    );
  }
  return false;
}

function latestTaskEventClearsPlan<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  resultByToolUseId: ReadonlyMap<string, string>,
  latestPlanIndex: number,
): boolean {
  const latest = messages[latestPlanIndex];
  const latestToolName = toolNameOf(latest);
  const latestResultText = resultByToolUseId.get(toolUseIdOf(latest) ?? '');
  if (latestToolName === 'TaskList') return taskListResultClearsPlan(latestResultText);
  if (latestToolName !== 'TaskUpdate' && latestToolName !== 'TaskGet') return false;
  if (taskToolStatus(latest, latestResultText) !== 'deleted') return false;

  const taskState = new Map<string, MessageRenderTodoItem>();
  let previousTaskTodos: MessageRenderTodoItem[] | null = null;
  let resolvedTaskContext = false;

  for (let index = 0; index <= latestPlanIndex; index += 1) {
    const message = messages[index];
    if (agentPlanSource(toolNameOf(message)) !== 'task') continue;

    const resultText = resultByToolUseId.get(toolUseIdOf(message) ?? '');
    const startsNewSession =
      previousTaskTodos === null ||
      (
        previousTaskTodos.every((todo) => todo.status === 'completed') &&
        !taskToolTargetsExistingTask(message, resultText, taskState)
      );
    if (startsNewSession) taskState.clear();

    const hadTaskContext = taskState.size > 0;
    const parsed = applyTaskPlanTool(
      taskState,
      message,
      resultText,
    );
    if (parsed) {
      resolvedTaskContext = true;
      previousTaskTodos = parsed;
      continue;
    }
    if (index === latestPlanIndex) {
      return resolvedTaskContext && hadTaskContext && taskState.size === 0;
    }
  }
  return false;
}

function scanTaskPlanWindows<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
  resultByToolUseId: ReadonlyMap<string, string>,
  latestPlanIndex: number,
  hasEarlierMessages: boolean,
  onTask?: (index: number, resolved: boolean) => void,
): boolean {
  const taskState = new Map<string, MessageRenderTodoItem>();
  const unresolvedTaskStatuses = new Map<
    string,
    MessageRenderTodoItem['status'] | 'deleted'
  >();
  let previousTaskTodos: MessageRenderTodoItem[] | null = null;
  let sawTaskEvent = false;
  let currentSessionBoundaryKnown = !hasEarlierMessages;
  let lastUserBoundaryIndex = -1;
  let currentSessionUserBoundaryIndex = -1;

  for (let index = 0; index <= latestPlanIndex; index += 1) {
    const message = messages[index];
    if (isPlanUserBoundary(message)) {
      lastUserBoundaryIndex = index;
      continue;
    }
    if (agentPlanSource(toolNameOf(message)) !== 'task') continue;

    const toolName = toolNameOf(message);
    const resultText = resultByToolUseId.get(toolUseIdOf(message) ?? '');
    const resultTasks = taskRecordsFromResult(resultText);
    const input = readRecord(toolInputOf(message)) ?? {};
    const targetTaskId = taskId(input) ?? taskId(resultTasks[0]);
    const hasPreviousTaskContext =
      previousTaskTodos !== null || unresolvedTaskStatuses.size > 0;
    const previousAllDone =
      hasPreviousTaskContext &&
      (previousTaskTodos?.every((todo) => todo.status === 'completed') ?? true) &&
      [...unresolvedTaskStatuses.values()].every(
        (status) => status === 'completed' || status === 'deleted',
      );
    const targetsExistingTask = taskToolTargetsExistingTask(message, resultText, taskState);
    const continuesCompletedTaskSession =
      previousAllDone &&
      (targetsExistingTask ||
        Boolean(targetTaskId && unresolvedTaskStatuses.has(targetTaskId)));
    const crossesUserBoundary =
      sawTaskEvent &&
      lastUserBoundaryIndex > currentSessionUserBoundaryIndex &&
      !targetsExistingTask;
    const startsNewSession =
      !sawTaskEvent ||
      crossesUserBoundary ||
      (previousAllDone && !continuesCompletedTaskSession);
    if (startsNewSession) {
      const startsAfterCompletedSession =
        sawTaskEvent && previousAllDone && !continuesCompletedTaskSession;
      const startsWithTaskCreateAfterVisibleUser =
        toolName === 'TaskCreate' &&
        lastUserBoundaryIndex >= 0 &&
        (!sawTaskEvent || crossesUserBoundary);
      taskState.clear();
      unresolvedTaskStatuses.clear();
      previousTaskTodos = null;
      currentSessionBoundaryKnown =
        !hasEarlierMessages ||
        startsAfterCompletedSession ||
        startsWithTaskCreateAfterVisibleUser;
      currentSessionUserBoundaryIndex = lastUserBoundaryIndex;
    }
    sawTaskEvent = true;

    if (toolName === 'TaskList') {
      if (taskListResultIsAuthoritative(resultText)) {
        currentSessionBoundaryKnown = true;
      }
      if (resultTasks.length > 0) {
        const previousTaskState = new Map(taskState);
        unresolvedTaskStatuses.clear();
        for (const task of resultTasks) {
          const id = taskId(task);
          const status = normalizeTaskStatus(task.status) ?? 'pending';
          if (!id || status === 'deleted') continue;
          if (!taskContent(task) && !previousTaskState.has(id)) {
            unresolvedTaskStatuses.set(id, status);
          }
        }
      } else if (taskListResultClearsPlan(resultText)) {
        unresolvedTaskStatuses.clear();
      }
    } else if (toolName !== 'TaskCreate') {
      const resultTask = resultTasks[0];
      const id = taskId(input) ?? taskId(resultTask);
      if (id && !taskState.has(id)) {
        unresolvedTaskStatuses.set(
          id,
          taskToolStatus(message, resultText) ?? 'pending',
        );
      }
    }

    const parsed = applyTaskPlanTool(taskState, message, resultText);
    for (const id of taskState.keys()) unresolvedTaskStatuses.delete(id);
    previousTaskTodos = parsed ?? currentTaskTodos(taskState);
    if (
      previousTaskTodos === null &&
      unresolvedTaskStatuses.size === 0 &&
      taskState.size === 0
    ) {
      previousTaskTodos = [];
    }
    onTask?.(index, currentSessionBoundaryKnown && unresolvedTaskStatuses.size === 0);
  }

  return currentSessionBoundaryKnown && unresolvedTaskStatuses.size === 0;
}

function buildToolResultLookup<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const message of messages) {
    const toolUseId = toolUseIdOf(message);
    if (!toolUseId || !isToolResultSource(message)) continue;
    const result = toolResultTextOf(message);
    if (result !== undefined) out.set(toolUseId, result);
  }
  return out;
}

function collectAgentPlanToolUseIds<TMessage extends MessageRenderSourceMessageLike>(
  messages: readonly TMessage[],
): Set<string> {
  const out = new Set<string>();
  for (const message of messages) {
    if (!isAgentPlanToolName(toolNameOf(message))) continue;
    const toolUseId = toolUseIdOf(message);
    if (toolUseId) out.add(toolUseId);
  }
  return out;
}

function isAgentPlanToolResult(
  message: MessageRenderSourceMessageLike,
  agentPlanToolUseIds: ReadonlySet<string>,
): boolean {
  if (!isToolResultSource(message)) return false;
  const toolUseId = toolUseIdOf(message);
  return Boolean(toolUseId && agentPlanToolUseIds.has(toolUseId));
}

function agentPlanSource(toolName: string | undefined): MessageRenderTodoSource | null {
  if (toolName === 'TodoWrite') return 'todo';
  if (toolName === 'update_plan') return 'codex';
  if (toolName && TASK_PLAN_TOOL_NAMES.has(toolName)) return 'task';
  return null;
}

function normalizeTodoStatus(value: unknown): MessageRenderTodoItem['status'] | null {
  if (value === 'pending' || value === 'completed') return value;
  if (value === 'in_progress' || value === 'inProgress' || value === 'running') return 'in_progress';
  return null;
}

function normalizeTaskStatus(status: unknown): MessageRenderTodoItem['status'] | 'deleted' | null {
  if (status === 'pending' || status === 'in_progress' || status === 'completed') return status;
  if (status === 'running' || status === 'inProgress') return 'in_progress';
  if (status === 'deleted') return 'deleted';
  return null;
}

function taskToolStatus(
  message: MessageRenderSourceMessageLike,
  resultText: string | undefined,
): MessageRenderTodoItem['status'] | 'deleted' | null {
  const toolName = toolNameOf(message);
  const input = readRecord(toolInputOf(message));
  const resultTask = taskRecordsFromResult(resultText)[0];
  if (toolName === 'TaskGet' && resultTask) return normalizeTaskStatus(resultTask.status);
  return normalizeTaskStatus(input?.status ?? resultTask?.status);
}

function taskToolTargetsExistingTask(
  message: MessageRenderSourceMessageLike,
  resultText: string | undefined,
  taskState: ReadonlyMap<string, MessageRenderTodoItem>,
): boolean {
  const toolName = toolNameOf(message);
  if (toolName === 'TaskList') {
    return taskRecordsFromResult(resultText).some((task) => {
      const id = taskId(task);
      return Boolean(id && taskState.has(id));
    });
  }
  if (toolName !== 'TaskUpdate' && toolName !== 'TaskGet') return false;
  const input = readRecord(toolInputOf(message));
  const resultTask = taskRecordsFromResult(resultText)[0];
  const id = taskId(input ?? undefined) ?? taskId(resultTask);
  return Boolean(id && taskState.has(id));
}

function extractStructuredPlanItems(items: unknown): MessageRenderTodoItem[] | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const todos = items
    .map((item): MessageRenderTodoItem | null => {
      const record = readRecord(item);
      if (!record) return null;
      const rawContent = record.content ?? record.text ?? record.step ?? record.title;
      const content = typeof rawContent === 'string' ? rawContent.trim() : String(rawContent ?? '').trim();
      if (!content) return null;
      return {
        content,
        status: normalizeTodoStatus(record.status) ?? 'pending',
      };
    })
    .filter((item): item is MessageRenderTodoItem => item !== null);
  return todos.length > 0 ? todos : null;
}

function normalizePlanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\s*\[[ xX-]\]\s+/, '')
    .trim();
}

function applyTaskPlanTool(
  taskState: Map<string, MessageRenderTodoItem>,
  message: MessageRenderSourceMessageLike,
  resultText: string | undefined,
): MessageRenderTodoItem[] | null {
  const toolName = toolNameOf(message);
  if (!TASK_PLAN_TOOL_NAMES.has(toolName)) return null;
  const input = readRecord(toolInputOf(message)) ?? {};
  const resultTasks = taskRecordsFromResult(resultText);

  if (toolName === 'TaskList') {
    if (resultTasks.length === 0) {
      if (taskListResultClearsPlan(resultText)) {
        taskState.clear();
        return null;
      }
      return currentTaskTodos(taskState);
    }
    const previousTaskState = new Map(taskState);
    taskState.clear();
    for (const task of resultTasks) {
      const id = taskId(task);
      if (!id) continue;
      const status = normalizeTaskStatus(task.status) ?? 'pending';
      if (status === 'deleted') continue;
      const content = taskContent(task) ?? previousTaskState.get(id)?.content;
      if (!content) continue;
      taskState.set(id, {
        content,
        status,
      });
    }
    return currentTaskTodos(taskState);
  }

  const resultTask = resultTasks[0];
  if (toolName === 'TaskCreate') {
    const id = taskId(resultTask) ?? taskId(input) ?? `task-create:${toolUseIdOf(message) ?? sourceClientId(message)}`;
    const status = normalizeTaskStatus(resultTask?.status);
    const content = taskContent(input) ?? taskContent(resultTask);
    if (!content) return currentTaskTodos(taskState);
    taskState.set(id, {
      content,
      status: status && status !== 'deleted' ? status : 'pending',
    });
    return currentTaskTodos(taskState);
  }

  const id = taskId(input) ?? taskId(resultTask);
  if (!id) return currentTaskTodos(taskState);

  const existing = taskState.get(id);
  const suppliedContent = taskContent(input) ?? taskContent(resultTask);
  if (!existing && !suppliedContent) return null;

  if (toolName === 'TaskGet' && resultTask) {
    const status = normalizeTaskStatus(resultTask.status) ?? taskState.get(id)?.status ?? 'pending';
    if (status === 'deleted') {
      taskState.delete(id);
    } else {
      const content = taskContent(resultTask) ?? existing?.content;
      if (!content) return currentTaskTodos(taskState);
      taskState.set(id, {
        content,
        status,
      });
    }
    return currentTaskTodos(taskState);
  }

  const status = normalizeTaskStatus(input.status ?? resultTask?.status) ?? existing?.status ?? 'pending';
  if (status === 'deleted') {
    taskState.delete(id);
    return currentTaskTodos(taskState);
  }
  const content = suppliedContent ?? existing?.content;
  if (!content) return currentTaskTodos(taskState);
  taskState.set(id, {
    content,
    status,
  });
  return currentTaskTodos(taskState);
}

function taskListResultClearsPlan(resultText: string | undefined): boolean {
  const parsed = tryParseJsonRecord(resultText);
  if (!parsed || !Array.isArray(parsed.tasks)) return false;
  return parsed.tasks.every((task) => {
    const record = readRecord(task);
    return Boolean(record && normalizeTaskStatus(record.status) === 'deleted');
  });
}

function taskListResultIsAuthoritative(resultText: string | undefined): boolean {
  const parsed = tryParseJsonRecord(resultText);
  return Boolean(parsed && Array.isArray(parsed.tasks));
}

function currentTaskTodos(taskState: Map<string, MessageRenderTodoItem>): MessageRenderTodoItem[] | null {
  const todos = [...taskState.values()].filter((todo) => todo.content.trim().length > 0);
  return todos.length > 0 ? todos : null;
}

function taskRecordsFromResult(resultText: string | undefined): Array<Record<string, unknown>> {
  const parsed = tryParseJsonRecord(resultText);
  if (!parsed) return taskRecordsFromPlainResult(resultText);
  const rawTasks = parsed.tasks;
  if (Array.isArray(rawTasks)) {
    return rawTasks.filter((task): task is Record<string, unknown> =>
      Boolean(task && typeof task === 'object' && !Array.isArray(task)),
    );
  }
  const rawTask = parsed.task;
  if (rawTask && typeof rawTask === 'object' && !Array.isArray(rawTask)) {
    return [rawTask as Record<string, unknown>];
  }
  if (taskId(parsed) || taskContent(parsed)) return [parsed];
  return taskRecordsFromPlainResult(resultText);
}

function taskRecordsFromPlainResult(resultText: string | undefined): Array<Record<string, unknown>> {
  if (!resultText?.trim()) return [];
  const tasks: Array<Record<string, unknown>> = [];
  for (const rawLine of resultText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const created = parsePlainTaskCreatedLine(line);
    if (created) {
      tasks.push(created);
      continue;
    }

    const snapshot = parsePlainTaskSnapshotLine(line);
    if (snapshot) {
      tasks.push(snapshot);
    }
  }
  return tasks;
}

function parsePlainTaskCreatedLine(line: string): Record<string, unknown> | null {
  if (!line.toLowerCase().startsWith('task')) return null;
  if (!isWhitespaceCode(line.charCodeAt('task'.length))) return null;
  const afterTask = line.slice('task'.length).trimStart();
  if (!afterTask.startsWith('#')) return null;
  const afterHash = afterTask.slice(1);
  const idEnd = firstWhitespaceIndex(afterHash);
  if (idEnd <= 0) return null;
  const id = afterHash.slice(0, idEnd);
  const rest = afterHash.slice(idEnd).trimStart();
  const marker = 'created successfully:';
  if (!rest.toLowerCase().startsWith(marker)) return null;
  const subject = rest.slice(marker.length).trim();
  return subject ? { id, status: 'pending', subject } : null;
}

function parsePlainTaskSnapshotLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith('#')) return null;
  const afterHash = line.slice(1);
  const idEnd = firstWhitespaceIndex(afterHash);
  if (idEnd <= 0) return null;
  const id = afterHash.slice(0, idEnd);
  const rest = afterHash.slice(idEnd).trimStart();
  if (!rest.startsWith('[')) return null;
  const statusEnd = rest.indexOf(']');
  if (statusEnd <= 1) return null;
  const status = rest.slice(1, statusEnd).trim();
  let subject = rest.slice(statusEnd + 1).trim();
  const trailingMetaStart = subject.lastIndexOf(' [');
  if (trailingMetaStart > 0 && subject.endsWith(']')) {
    subject = subject.slice(0, trailingMetaStart).trim();
  }
  return subject ? { id, status, subject } : null;
}

function firstWhitespaceIndex(value: string): number {
  for (let index = 0; index < value.length; index++) {
    if (isWhitespaceCode(value.charCodeAt(index))) {
      return index;
    }
  }
  return -1;
}

function isWhitespaceCode(code: number): boolean {
  return code === 9 || code === 10 || code === 11 || code === 12 || code === 13 || code === 32;
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function taskContent(record: Record<string, unknown> | undefined): string | undefined {
  return firstString(record, ['subject', 'content', 'description', 'activeForm', 'active_form', 'title', 'text']);
}

function taskId(record: Record<string, unknown> | undefined): string | undefined {
  return firstString(record, ['taskId', 'task_id', 'id']);
}

const FIRST_NON_JSON_WHITESPACE = /[^ \t\n\r]/;

function tryParseJsonRecord(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  const first = FIRST_NON_JSON_WHITESPACE.exec(text);
  if (!first || text[first.index] !== '{') return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return readRecord(parsed);
  } catch {
    return null;
  }
}

type MessageRenderEndTimestamp<TMessage extends MessageRenderNormalizedMessage> = (
  item: MessageRenderItem<TMessage>,
) => number | null;

function messageRenderItemSourceIds<TMessage extends MessageRenderNormalizedMessage>(
  item: MessageRenderItem<TMessage>,
): readonly string[] {
  if (item.type === 'message' || item.type === 'thinking') return [messageClientId(item.message)];
  if (item.type === 'tool_group' || item.type === 'tool_media') return item.tools.map((tool) => messageClientId(tool));
  if (item.type === 'agent_task') return item.toolCall ? [messageClientId(item.toolCall)] : [];
  return [];
}

function groupMessageWorkRuns<TMessage extends MessageRenderNormalizedMessage>(
  items: readonly MessageRenderItem<TMessage>[],
  isSessionStreaming: boolean,
  partialWorkBySourceId?: ReadonlyMap<string, HistoryWorkSummary>,
): MessageRenderItem<TMessage>[] {
  let rangeEnds: Map<MessageRenderItem<TMessage>, number> | undefined;
  if (partialWorkBySourceId?.size) {
    rangeEnds = new Map();
    const seenRanges = new Set<string>();
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      for (const id of messageRenderItemSourceIds(item)) {
        const range = partialWorkBySourceId.get(id);
        if (!range || seenRanges.has(range.key)) continue;
        seenRanges.add(range.key);
        rangeEnds.set(item, Math.max(rangeEnds.get(item) ?? range.endedAtMs, range.endedAtMs));
      }
    }
  }
  const endTimestamp: MessageRenderEndTimestamp<TMessage> = rangeEnds
    ? (item) => {
        const end = itemEndTimestamp(item);
        const rangeEnd = rangeEnds!.get(item);
        return rangeEnd === undefined ? end : maxTimestamp(end, rangeEnd);
      }
    : itemEndTimestamp;
  return groupWorkRuns<MessageRenderItem<TMessage>, MessageRenderWorkChildItem<TMessage>>(
    items, isSessionStreaming, {
      isUserBoundary: (item) => item.type === 'message' && item.message.kind === 'user' && !isSteerUserRow(item.message.source),
      isContinuationBoundary: (item) => item.type === 'message' && isContinuationMessage(item.message.source),
      isAnswer: isAssistantAnswerCandidate,
      canPrependToAnswer: (item) => item.type !== 'message' || item.message.source.agentMeta?.assistantPhase !== 'commentary',
      isSealedAnswer: (item) => item.type === 'message' && isCompletedAssistantMessage(item.message),
      isCompactBoundary: isCompactBoundaryItem,
      isActivity: isWorkActivityItem,
      isArchivable: (item): item is MessageRenderWorkChildItem<TMessage> =>
        !isRunningAgentTaskItem(item) && !isDeliveryProseItem(item) && isWorkChild(item),
      startTimestamp: itemTimestamp,
      endTimestamp,
      boundaryTimestamp,
      userBoundaryEnd: (item, previousEnd) => maxTimestamp(previousEnd, itemEndTimestamp(item)),
      createGroup: (run, next, streaming, boundary, activeTurn) =>
        createWorkGroup(run, next, streaming, boundary, endTimestamp, activeTurn),
      createCompletedGroup: (run, next, boundary) => createCompletedWorkGroup(run, next, boundary, endTimestamp),
      createProcessFold: (children, next, boundary, state) => createProcessWorkFold(children, next, boundary, state, endTimestamp),
      activeStandalone: (item, isStreaming) => item.type === 'todo' ? { ...item, isStreaming } : item,
    },
  );
}

export function isRunningAgentTaskItem<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): boolean {
  if (item.type !== 'agent_task') return false;
  const status = deriveAgentTaskStatus(item.update?.status, item.toolCall?.secondaryBody, {
    persistedStatus: item.toolCall?.agentTaskStatus,
    resultIsLaunchReceipt:
      item.toolCall !== undefined &&
      (subagentSpawnReceiptName(
        toolNameOf(item.toolCall.source),
        toolInputOf(item.toolCall.source),
        item.toolCall.secondaryBody,
      ) !== undefined
        || subagentSpawnResultIndicatesRunning(
          toolNameOf(item.toolCall.source),
          item.toolCall.secondaryBody,
          item.update?.provider,
        )),
  });
  return status === 'running';
}

function isCompletedAssistantMessage(message: MessageRenderNormalizedMessage): boolean {
  return !message.failedSamplingAttempt && message.turnCompleted === true;
}

function isAssistantAnswerCandidate<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): item is MessageRenderMessageItem<TMessage> {
  return item.type === 'message'
    && item.message.kind === 'assistant'
    && !item.message.failedSamplingAttempt
    && item.message.body.trim().length > 0;
}

function isCompactBoundaryItem<TMessage extends MessageRenderNormalizedMessage>(
  item: MessageRenderItem<TMessage>,
): item is MessageRenderMessageItem<TMessage> {
  return item.type === 'message'
    && item.message.kind === 'system'
    && item.message.label === 'system:compact';
}

const DELIVERY_PROSE_MIN_LENGTH = 600;

const MARKDOWN_HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+\S/m;

const MARKDOWN_TABLE_DIVIDER_RE = /^[ \t]{0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|[-:| \t]*$/m;

const MARKDOWN_LIST_ITEM_RE = /^[ \t]{0,3}(?:[-*+][ \t]+|\d{1,3}[.)][ \t]+)\S/gm;

const DELIVERY_PROSE_MIN_LIST_ITEMS = 3;

const MARKDOWN_IMAGE_RE = /!\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/;
const HTML_IMAGE_RE = /<img(?=[\s/>])[^<>]*\ssrc\s*=\s*["']?[^\s"'<>]+[^<>]*>/i;

export function isDeliveryProseText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (hasRichAnswer(trimmed)) return true;
  if (trimmed.length >= DELIVERY_PROSE_MIN_LENGTH) return true;
  if (MARKDOWN_HEADING_RE.test(trimmed)) return true;
  if (MARKDOWN_TABLE_DIVIDER_RE.test(trimmed)) return true;
  if (MARKDOWN_IMAGE_RE.test(trimmed) || HTML_IMAGE_RE.test(trimmed)) return true;
  const listItems = trimmed.match(MARKDOWN_LIST_ITEM_RE);
  return (listItems?.length ?? 0) >= DELIVERY_PROSE_MIN_LIST_ITEMS;
}

function isDeliveryProseItem<TMessage extends MessageRenderNormalizedMessage>(
  item: MessageRenderItem<TMessage>,
): boolean {
  return item.type === 'message'
    && item.message.kind === 'assistant'
    && !item.message.failedSamplingAttempt
    && isDeliveryProseText(item.message.body);
}

function isWorkChild<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): item is MessageRenderWorkChildItem<TMessage> {
  return (
    item.type === 'thinking'
    || item.type === 'tool_group'
    || item.type === 'agent_task'
    || (
      item.type === 'message'
      && item.message.kind === 'assistant'
      && item.message.body.trim().length > 0
    )
  );
}

function isWorkActivityItem<TMessage extends MessageRenderNormalizedMessage>(
  item: MessageRenderItem<TMessage>,
): item is Exclude<MessageRenderWorkChildItem<TMessage>, MessageRenderWorkGroupItem<TMessage>> {
  return !isRunningAgentTaskItem(item)
    && (item.type === 'thinking' || item.type === 'tool_group' || item.type === 'agent_task' ||
      (item.type === 'message' && item.message.kind === 'assistant' && item.message.failedSamplingAttempt === true));
}

function interactionAcceptedAtMs(
  source: MessageRenderSourceMessageLike | undefined,
): number | null {
  const autoReview = source?.agentMeta?.autoReviewUserText;
  if (!autoReview || typeof autoReview !== 'object' || Array.isArray(autoReview)) return null;
  const acceptedAt = (autoReview as { acceptedAt?: unknown }).acceptedAt;
  return typeof acceptedAt === 'number' && Number.isFinite(acceptedAt) && acceptedAt > 0
    ? acceptedAt
    : null;
}

function boundaryTimestamp<TMessage extends MessageRenderNormalizedMessage>(
  item: MessageRenderItem<TMessage> | undefined,
): number | null {
  if (item?.type !== 'message') return null;
  if (item.message.kind === 'ask_user' || item.message.kind === 'plan_review') {
    return interactionAcceptedAtMs(item.message.source);
  }
  return itemTimestamp(item);
}

function workChildrenHaveRunningTool<TMessage extends MessageRenderNormalizedMessage>(
  children: readonly MessageRenderWorkChildItem<TMessage>[],
): boolean {
  for (const child of children) {
    if (child.type === 'tool_group') {
      if (child.tools.some((tool) => tool.toolSettled === false)) return true;
      continue;
    }
    if (child.type === 'work_group') {
      if (child.hasRunningTools === true || workChildrenHaveRunningTool(child.children)) return true;
    }
  }
  return false;
}

function createWorkGroup<
  TMessage extends MessageRenderNormalizedMessage,
>(
  children: MessageRenderWorkChildItem<TMessage>[],
  nextItem: MessageRenderItem<TMessage> | undefined,
  isStreaming: boolean,
  previousBoundaryMs: number | null,
  endTimestamp: MessageRenderEndTimestamp<TMessage>,
  activeTurn = false,
): MessageRenderWorkGroupItem<TMessage> {
  const firstActivity = children.find((item) => item.type !== 'message' || item.message.kind === 'thinking');
  const anchor = itemTimestamp(firstActivity ?? children[0]);
  const start =
    previousBoundaryMs !== null && (anchor === null || previousBoundaryMs <= anchor)
      ? previousBoundaryMs
      : anchor;
  const nextIsHiddenAsyncAnswerBoundary =
    nextItem?.type === 'message'
    && nextItem.message.kind === 'user'
    && isAnsweredAsyncQuestionClientId(nextItem.message.source.clientId);
  const end =
    nextItem?.type === 'message' && !nextIsHiddenAsyncAnswerBoundary
      ? itemTimestamp(nextItem)
      : workRunFallbackEnd(children, endTimestamp);
  const durationMs = start !== null && end !== null && end >= start ? end - start : undefined;
  const hasRunningTools = activeTurn && !isStreaming && workChildrenHaveRunningTool(children);
  return {
    type: 'work_group',
    key: `work-${workChildKey(firstActivity ?? children[0])}`,
    children,
    durationMs,
    isStreaming,
    ...(hasRunningTools ? { hasRunningTools: true } : {}),
    ...(start !== null ? { startedAtMs: start } : {}),
  };
}

function createCompletedWorkGroup<TMessage extends MessageRenderNormalizedMessage>(
  run: MessageRenderWorkChildItem<TMessage>[],
  nextItem: MessageRenderItem<TMessage> | undefined,
  previousBoundaryMs: number | null,
  endTimestamp: MessageRenderEndTimestamp<TMessage>,
): MessageRenderWorkGroupItem<TMessage> {
  const hasAssistantText = run.some(
    (item) => item.type === 'message' && item.message.kind === 'assistant' && !item.message.failedSamplingAttempt,
  );
  if (!hasAssistantText) return createWorkGroup(run, nextItem, false, previousBoundaryMs, endTimestamp);

  const children: MessageRenderWorkChildItem<TMessage>[] = [];
  let activityRun: MessageRenderWorkChildItem<TMessage>[] = [];
  let innerPreviousBoundaryMs = previousBoundaryMs;
  const flushActivityRun = (activityNextItem?: MessageRenderItem<TMessage>) => {
    if (activityRun.length === 0) return;
    children.push(
      createWorkGroup(activityRun, activityNextItem, false, innerPreviousBoundaryMs, endTimestamp),
    );
    activityRun = [];
  };
  for (const item of run) {
    if (item.type !== 'work_group' && isWorkActivityItem(item)) {
      activityRun.push(item);
    } else {
      flushActivityRun(item);
      children.push(item);
      innerPreviousBoundaryMs = boundaryTimestamp(item);
    }
  }
  flushActivityRun(nextItem);
  const outer = createWorkGroup(run, nextItem, false, previousBoundaryMs, endTimestamp);
  const firstActivity = run.find((item) => item.type !== 'message' || item.message.kind === 'thinking');
  return {
    ...outer,
    key: `work-summary-${workChildKey(firstActivity ?? run[0])}`,
    children,
    isStreaming: false,
  };
}

function createProcessWorkFold<TMessage extends MessageRenderNormalizedMessage>(
  children: MessageRenderItem<TMessage>[],
  nextItem: MessageRenderItem<TMessage> | undefined,
  previousBoundaryMs: number | null,
  state: WorkProcessFoldState,
  endTimestamp: MessageRenderEndTimestamp<TMessage>,
): MessageRenderWorkGroupItem<TMessage> {
  const groupChildren = children as MessageRenderWorkChildItem<TMessage>[];
  const flat = groupChildren.flatMap((child) => child.type === 'work_group' ? child.children : [child]);
  const outer = createWorkGroup(flat, nextItem, state.running, previousBoundaryMs, endTimestamp);
  const firstActivity = flat.find((item) => item.type !== 'message' || item.message.kind === 'thinking');
  const foldedCount = Math.max(0, groupChildren.length - Math.max(0, state.openTail));
  const hasRunningTools = state.activeTurn === true
    && workChildrenHaveRunningTool(groupChildren.slice(0, foldedCount));
  return {
    ...outer,
    key: `work-summary-${workChildKey(firstActivity ?? flat[0])}`,
    children: groupChildren,
    isStreaming: state.running,
    ...(hasRunningTools ? { hasRunningTools: true } : {}),
    openTail: state.openTail,
  };
}

function workRunFallbackEnd<TMessage extends MessageRenderNormalizedMessage>(
  run: readonly MessageRenderWorkChildItem<TMessage>[],
  endTimestamp: MessageRenderEndTimestamp<TMessage>,
): number | null {
  let latest: number | null = null;
  for (const item of run) {
    latest = maxTimestamp(latest, endTimestamp(item));
  }
  return latest;
}

export function formatDuration(
  ms: number,
  {
    minimumSeconds = 1,
    alwaysShowRemainder = false,
    padRemainder = false,
    formatLongDuration,
  }: {
    minimumSeconds?: number;
    alwaysShowRemainder?: boolean;
    padRemainder?: boolean;
    formatLongDuration?: (parts: { days: number; hours: string; minutes: string }) => string;
  } = {},
): string {
  const totalSec = Math.max(minimumSeconds, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const formatRemainder = (value: number) => padRemainder ? String(value).padStart(2, '0') : String(value);
  if (totalSec >= 3_600) {
    const days = Math.floor(totalSec / 86_400);
    const hours = Math.floor((totalSec % 86_400) / 3_600);
    const minutes = Math.floor((totalSec % 3_600) / 60);
    if (formatLongDuration) {
      return formatLongDuration({
        days,
        hours: days > 0 ? formatRemainder(hours) : String(hours),
        minutes: formatRemainder(minutes),
      });
    }
    return days > 0
      ? `${days}d ${formatRemainder(hours)}h ${formatRemainder(minutes)}m`
      : `${hours}h ${formatRemainder(minutes)}m`;
  }
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (seconds === 0 && !alwaysShowRemainder) return `${minutes}m`;
  return `${minutes}m ${formatRemainder(seconds)}s`;
}

function itemTimestamp<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): number | null {
  const createdAt = itemCreatedAt(item);
  const timestamp = new Date(createdAt).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function itemCreatedAt<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): string {
  if (item.type === 'tool_group' || item.type === 'tool_media') return item.tools[0]?.createdAt ?? '';
  if (item.type === 'todo') return item.createdAt;
  if (item.type === 'agent_task') return item.createdAt;
  if (item.type === 'work_group') return item.children[0] ? itemCreatedAt(item.children[0]) : '';
  return item.message.createdAt;
}

function itemEndTimestamp<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderItem<TMessage>): number | null {
  if (item.type === 'tool_group' || item.type === 'tool_media') {
    let end: number | null = null;
    for (const tool of item.tools) {
      end = maxTimestamp(end, parseTimestampMs(tool.createdAt));
      end = maxTimestamp(end, parseTimestampMs(tool.settledAt));
    }
    return end ?? itemTimestamp(item);
  }
  if (item.type === 'agent_task') {
    const liveEnd = parseTimestampMs(
      item.update?.updatedAt ?? item.update?.createdAt ?? item.toolCall?.createdAt,
    ) ?? itemTimestamp(item);
    return maxTimestamp(liveEnd, parseTimestampMs(item.toolCall?.settledAt));
  }
  if (item.type === 'work_group') {
    let latest: number | null = null;
    for (const child of item.children) {
      latest = maxTimestamp(latest, itemEndTimestamp(child));
    }
    return latest;
  }
  const start = itemTimestamp(item);
  if (item.type === 'thinking' && start !== null) {
    const durationMs = item.durationMs;
    return start + (typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? Math.max(0, durationMs)
      : 0);
  }
  return start;
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function parseTimestampMs(createdAt: string | null | undefined): number | null {
  if (!createdAt) return null;
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function workChildKey<
  TMessage extends MessageRenderNormalizedMessage,
>(item: MessageRenderWorkChildItem<TMessage>): string {
  if (item.type === 'tool_group') return messageClientId(item.tools[0]);
  if (item.type === 'todo') return item.key.startsWith('todo-') ? item.key.slice('todo-'.length) : item.key;
  if (item.type === 'agent_task') return item.toolCall ? messageClientId(item.toolCall) : item.key;
  if (item.type === 'work_group') return item.key;
  return messageClientId(item.message);
}

function messageClientId(message: MessageRenderNormalizedMessage | undefined): string {
  if (!message) return 'unknown';
  return sourceClientId(message.source) || message.key;
}

function sourceClientId(message: MessageRenderSourceMessageLike | undefined): string {
  if (!message) return 'unknown';
  return message.clientId || message.id || 'unknown';
}

function toolNameOf(message: MessageRenderSourceMessageLike): string {
  if (typeof message.toolName === 'string') return message.toolName;
  const content = readRecord(message.content);
  if (typeof content?.toolName === 'string') return content.toolName;
  if (typeof content?.name === 'string') return content.name;
  return '';
}

function toolInputOf(message: MessageRenderSourceMessageLike): unknown {
  if (message.toolInput !== undefined) return message.toolInput;
  const content = readRecord(message.content);
  return content?.input;
}

function planRowSealOf(
  message: MessageRenderSourceMessageLike | undefined,
): { sealed: boolean; sealedAtMs?: number } {
  if (!message) return { sealed: false };
  const content = readRecord(message.content);
  const sealed =
    message.terminalPlanSnapshot === true ||
    (message.terminalPlanSnapshot === undefined && content?.terminalPlanSnapshot === true);
  if (!sealed) return { sealed: false };
  const sealedAtMs =
    typeof message.terminalPlanAtMs === 'number'
      ? message.terminalPlanAtMs
      : typeof content?.terminalPlanAtMs === 'number'
        ? content.terminalPlanAtMs
        : undefined;
  return { sealed: true, ...(sealedAtMs !== undefined ? { sealedAtMs } : {}) };
}

function planRowTurnFailed(message: MessageRenderSourceMessageLike | undefined): boolean {
  if (!message) return false;
  if (message.turnCompleted === false) return true;
  const content = readRecord(message.content);
  return message.turnCompleted === undefined && content?.turnCompleted === false;
}

function toolUseIdOf(message: MessageRenderSourceMessageLike): string | undefined {
  if (typeof message.toolUseId === 'string' && message.toolUseId.length > 0) return message.toolUseId;
  const content = readRecord(message.content);
  if (typeof content?.toolUseId === 'string' && content.toolUseId.length > 0) return content.toolUseId;
  if (typeof content?.id === 'string' && content.id.length > 0) return content.id;
  return undefined;
}

function isToolResultSource(message: MessageRenderSourceMessageLike): boolean {
  if (message.role === 'tool_result') return true;
  const content = readRecord(message.content);
  return content?.role === 'tool_result' || content?.type === 'tool_result' || content?.kind === 'tool_result';
}

function toolResultTextOf(message: MessageRenderSourceMessageLike): string | undefined {
  if (typeof message.content === 'string') return message.content;
  const content = readRecord(message.content);
  if (typeof content?.content === 'string') return content.content;
  if (typeof content?.result === 'string') return content.result;
  if (typeof content?.text === 'string') return content.text;
  return undefined;
}

function parseThinking(message: MessageRenderSourceMessageLike): { durationMs?: number; redacted: boolean } {
  const content = readRecord(message.content);
  const durationMs = typeof content?.durationMs === 'number' && Number.isFinite(content.durationMs)
    ? content.durationMs
    : undefined;
  return {
    durationMs,
    redacted: content?.isRedacted === true,
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function extractTodosFromSourceMessage(message: MessageRenderSourceMessageLike): MessageRenderTodoItem[] | null {
  const input = readRecord(readRecord(message.content)?.input);
  const todos = input?.todos;
  if (!Array.isArray(todos) || todos.length === 0) return null;

  return todos.map((item) => {
    const record = readRecord(item);
    const rawStatus = typeof record?.status === 'string' ? record.status : '';
    const status = rawStatus === 'completed' || rawStatus === 'in_progress' || rawStatus === 'pending'
      ? rawStatus
      : 'pending';
    const content = typeof record?.content === 'string'
      ? record.content
      : String(record?.content ?? '');
    const activeForm = typeof record?.activeForm === 'string' ? record.activeForm : undefined;
    return { content, status, activeForm };
  });
}
