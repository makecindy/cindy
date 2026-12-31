import { isAgentTaskToolCall } from '@cindy/maker-shared/message-normalize';
import {
  backgroundBashResultIndicatesRunning,
  deriveAgentTaskStatus,
  isClaudeSubagentResult,
  isSubagentResultError,

  lookupSubagentRunStatus,
  normalizeAgentTaskTerminalStatus,

  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
  type SubagentRunStatusIndex,
} from '@cindy/maker-shared/agent-task';

import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskStatus, AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

export interface SessionTaskItem {
  key: string;
  taskId?: string;
  kind: 'workflow' | 'agent' | 'bash' | 'other';
  title: string;
  status: AgentTaskStatus;
  provider: AgentTaskUpdate['provider'];
  update?: AgentTaskUpdate;
  toolCallClientId?: string;
  toolUseId?: string;
  resultPreview?: string;
  orderIndex: number;
}

export interface SessionTaskLists {
  running: SessionTaskItem[];
  completed: SessionTaskItem[];
}

const TITLE_MAX = 96;

const KNOWN_TASK_TYPE_KIND: Readonly<Record<string, SessionTaskItem['kind']>> = {
  local_workflow: 'workflow',
  local_agent: 'agent',
  local_bash: 'bash',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function readInputString(input: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function compactText(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

interface ToolCallShape {
  toolName: string;
  toolInput: unknown;
  toolUseId: string | undefined;
}

function readToolCall(m: Message | ChatMessage): ToolCallShape {
  const c = isRecord(m.content) ? m.content : undefined;
  const top = m as unknown as { toolName?: unknown; toolInput?: unknown };
  const toolName =
    typeof c?.toolName === 'string'
      ? c.toolName
      : typeof top.toolName === 'string'
        ? top.toolName
        : '';
  const toolInput = c && 'input' in c ? c.input : top.toolInput;
  const toolUseId =
    (typeof m.toolUseId === 'string' && m.toolUseId.length > 0 ? m.toolUseId : undefined) ??
    (typeof c?.toolUseId === 'string' && c.toolUseId.length > 0 ? c.toolUseId : undefined);
  return { toolName, toolInput, toolUseId };
}

function deriveKind(toolName: string | undefined, update: AgentTaskUpdate | undefined): SessionTaskItem['kind'] {
  const taskType = update?.taskType;
  if (taskType) return KNOWN_TASK_TYPE_KIND[taskType] ?? 'other';
  if (toolName === 'Workflow') return 'workflow';
  if (toolName === 'Bash') return 'bash';
  return 'agent';
}

function deriveTitle(
  kind: SessionTaskItem['kind'],
  provider: SessionTaskItem['provider'],
  update: AgentTaskUpdate | undefined,
  toolInput: unknown,
): string {
  if (kind === 'workflow') {
    return (
      compactText(
        update?.workflowName ??
          update?.title ??
          readInputString(toolInput, ['description', 'task', 'name']) ??
          readInputString(toolInput, ['prompt']),
        TITLE_MAX,
      ) ?? ''
    );
  }
  if (kind === 'bash') {
    return (
      compactText(
        update?.title ??
          readInputString(toolInput, ['description']) ??
          readInputString(toolInput, ['command']),
        TITLE_MAX,
      ) ?? ''
    );
  }
  return (
    compactText(
      update?.title ??
        readInputString(
          toolInput,
          provider === 'acp' ? ['name', 'description', 'task'] : ['description', 'task', 'name'],
        ) ??
        readInputString(toolInput, ['prompt']),
      TITLE_MAX,
    ) ?? ''
  );
}

export function extractWorkflowTaskId(content: unknown): string | undefined {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (isRecord(content) || Array.isArray(content)) {
    try {
      text = JSON.stringify(content);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }
  const match =
    /"task_?id"\s*:\s*"([A-Za-z0-9_-]{4,64})"/i.exec(text) ??
    /\bTask ID:\s*([A-Za-z0-9_-]{4,64})\b/.exec(text);
  return match?.[1];
}

const RESULT_PREVIEW_MAX = 2000;

function clipResultText(content: unknown): string | undefined {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (isRecord(content) || Array.isArray(content)) {
    try {
      text = JSON.stringify(content, null, 1);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= RESULT_PREVIEW_MAX) return trimmed;
  return `${trimmed.slice(0, RESULT_PREVIEW_MAX - 1)}…`;
}

function findUpdate(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  toolUseId: string | undefined,
  clientId: string,
): AgentTaskUpdate | undefined {
  if (!taskUpdates) return undefined;
  if (toolUseId) {
    const byToolUseId = taskUpdates.get(toolUseId);
    if (byToolUseId) return byToolUseId;
  }
  return taskUpdates.get(clientId);
}

const LOCAL_BASH_RECEIPT_RE =
  /^Command running in background with ID: (bash_[0-9a-f]{8})\. Output is being written to: /;

export function indexUniqueReceiptOwners(
  messages: readonly (Message | ChatMessage)[],
  readTaskId: (content: string) => string | undefined,
): Map<string, string> {
  const callCounts = new Map<string, number>();
  const taskIdsByToolUseId = new Map<string, Set<string>>();
  const ownersByTaskId = new Map<string, Set<string | null>>();
  for (const m of messages) {
    if (m.role === 'tool_use') {
      const { toolUseId } = readToolCall(m);
      if (toolUseId) callCounts.set(toolUseId, (callCounts.get(toolUseId) ?? 0) + 1);
      continue;
    }
    if (m.role !== 'tool_result' || typeof m.content !== 'string') continue;
    const taskId = readTaskId(m.content);
    if (!taskId) continue;
    const toolUseId = typeof m.toolUseId === 'string' && m.toolUseId.length > 0 ? m.toolUseId : null;
    ownersByTaskId.set(
      taskId,
      (ownersByTaskId.get(taskId) ?? new Set<string | null>()).add(toolUseId),
    );
    if (toolUseId) {
      taskIdsByToolUseId.set(
        toolUseId,
        (taskIdsByToolUseId.get(toolUseId) ?? new Set<string>()).add(taskId),
      );
    }
  }
  const ownerByTaskId = new Map<string, string>();
  for (const [toolUseId, taskIds] of taskIdsByToolUseId) {
    if (taskIds.size !== 1 || callCounts.get(toolUseId) !== 1) continue;
    const [taskId] = taskIds;
    if (ownersByTaskId.get(taskId)?.size === 1) {
      ownerByTaskId.set(taskId, toolUseId);
    }
  }
  return ownerByTaskId;
}

function indexLocalBashUpdatesByReceipt(
  messages: readonly (Message | ChatMessage)[],
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
): ReadonlyMap<string, AgentTaskUpdate> {
  const updateByToolUseId = new Map<string, AgentTaskUpdate>();
  if (!taskUpdates || taskUpdates.size === 0) return updateByToolUseId;
  const ownerByTaskId = indexUniqueReceiptOwners(
    messages,
    (content) => LOCAL_BASH_RECEIPT_RE.exec(content)?.[1],
  );
  for (const [taskId, toolUseId] of ownerByTaskId) {
    const update = taskUpdates.get(taskId);
    if (
      update?.taskId === taskId &&
      update.taskType === 'local_bash' &&
      update.provider === 'claude-code' &&
      !update.parentToolUseId
    ) {
      updateByToolUseId.set(toolUseId, update);
    }
  }
  return updateByToolUseId;
}

function completedTimestamp(item: SessionTaskItem): number | undefined {
  const iso = item.update?.updatedAt;
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function compareCompleted(a: SessionTaskItem, b: SessionTaskItem): number {
  const ta = completedTimestamp(a);
  const tb = completedTimestamp(b);
  if (ta !== undefined && tb !== undefined) return tb - ta || b.orderIndex - a.orderIndex;
  if (ta !== undefined) return -1;
  if (tb !== undefined) return 1;
  return b.orderIndex - a.orderIndex;
}

export function listSessionTasks(input: {
  messages: readonly (Message | ChatMessage)[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  isSessionStreaming: boolean;
  subagentRunStatuses?: SubagentRunStatusIndex;
}): SessionTaskLists {
  const { messages, taskUpdates, isSessionStreaming, subagentRunStatuses } = input;

  const settledToolUseIds = new Set<string>();
  const resultContentByToolUseId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== 'tool_result') continue;
    if (typeof m.toolUseId === 'string' && m.toolUseId.length > 0) {
      settledToolUseIds.add(m.toolUseId);
      resultContentByToolUseId.set(m.toolUseId, m.content);
    }
  }

  const localBashUpdates = indexLocalBashUpdatesByReceipt(messages, taskUpdates);
  const items: SessionTaskItem[] = [];
  const seenAliasKeys = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'tool_use') continue;
    const { toolName, toolInput, toolUseId } = readToolCall(msg);

    const isWorkflowTool = toolName === 'Workflow';
    const isBackgroundBash =
      toolName === 'Bash' && isRecord(toolInput) && toolInput.run_in_background === true;
    const history = 'agentMeta' in msg ? msg.agentMeta : isBackgroundBash ? msg : undefined;
    const persistedStatus = normalizeAgentTaskTerminalStatus(history?.agentTaskStatus);
    const bashResult = isBackgroundBash ? history?.backgroundBashResult : undefined;
    let update =
      findUpdate(taskUpdates, toolUseId, msg.clientId) ??
      (isBackgroundBash && toolUseId ? localBashUpdates.get(toolUseId) : undefined);
    if (!update && persistedStatus && bashResult && typeof bashResult.taskId === 'string' && /^[\w-]{1,128}$/.test(bashResult.taskId)) {
      update = {
        provider: 'claude-code', taskType: 'local_bash', status: persistedStatus,
        taskId: bashResult.taskId, parentToolUseId: toolUseId,
        ...(typeof bashResult.summary === 'string' ? { summary: bashResult.summary } : {}),
      };
    }
    const isTaskTool = isAgentTaskToolCall(toolName, msg, update);
    if (!isTaskTool && !isWorkflowTool && !isBackgroundBash) continue;

    let settled = toolUseId !== undefined && settledToolUseIds.has(toolUseId);
    let resultContent: unknown = settled && toolUseId
      ? resultContentByToolUseId.get(toolUseId)
      : undefined;
    for (let j = i + 1; !settled && j < messages.length && messages[j].role === 'tool_result'; j++) {
      const resultToolUseId = messages[j].toolUseId;
      if (typeof resultToolUseId !== 'string' || resultToolUseId.length === 0) {
        settled = true;
        resultContent = messages[j].content;
      }
    }

    if (isBackgroundBash && !update && !persistedStatus) {
      if (isSessionStreaming && !settled) continue;
      if (typeof resultContent === 'string' && isSubagentResultError(resultContent)) continue;
    }

    const derivedTaskId =
      isWorkflowTool && !update?.taskId ? extractWorkflowTaskId(resultContent) : undefined;

    const aliasKeys = [toolUseId, update?.taskId, update?.parentToolUseId, derivedTaskId].filter(
      (k): k is string => typeof k === 'string' && k.length > 0,
    );
    if (aliasKeys.some((k) => seenAliasKeys.has(k))) continue;
    for (const k of aliasKeys) seenAliasKeys.add(k);

    const kind = deriveKind(toolName, update);
    const resultText = typeof resultContent === 'string' ? resultContent : undefined;
    const resultIsError = isClaudeSubagentResult(toolName, update?.provider) && isSubagentResultError(resultText);
    const durableStatus = isWorkflowTool || isBackgroundBash
      ? undefined
      : lookupSubagentRunStatus(subagentRunStatuses, toolUseId, update);
    const status: AgentTaskStatus = isWorkflowTool
      ? update?.status ?? (settled ? 'completed' : isSessionStreaming ? 'running' : 'stopped')
      : update
        ? deriveAgentTaskStatus(update.status, resultText, {

            persistedStatus,

            durableStatus,

            resultIsLaunchReceipt:
              backgroundBashResultIndicatesRunning(toolName, toolInput, resultText)
              || subagentSpawnReceiptName(toolName, toolInput, resultText) !== undefined
              || subagentSpawnResultIndicatesRunning(toolName, resultText, update.provider),
            resultIsError,
          })
        : normalizeAgentTaskTerminalStatus(durableStatus)
          ?? (settled
            ? deriveAgentTaskStatus(resultIsError ? undefined : 'completed', resultText, {
                persistedStatus,
                resultIsError,
              })
            : (persistedStatus ?? (isSessionStreaming ? 'running' : 'stopped')));
    const provider: SessionTaskItem['provider'] =
      update?.provider ?? (toolName.startsWith('collab:') ? 'codex' : toolName === 'acp:subagent' ? 'acp' : 'claude-code');

    const taskId = update?.taskId ?? derivedTaskId;
    const resultPreview = kind === 'workflow' ? clipResultText(resultContent) : undefined;
    items.push({
      key: taskId ?? toolUseId ?? msg.clientId,
      ...(taskId ? { taskId } : {}),
      kind,
      title: deriveTitle(kind, provider, update, toolInput),
      status,
      provider,
      ...(update ? { update } : {}),
      toolCallClientId: msg.clientId,
      ...(toolUseId ? { toolUseId } : {}),
      ...(resultPreview !== undefined ? { resultPreview } : {}),
      orderIndex: i,
    });
  }

  if (taskUpdates) {
    const seenTaskIds = new Set<string>();
    let orphanOrder = messages.length;
    for (const update of taskUpdates.values()) {
      const durableStatus =
        update.taskType === 'local_bash' || update.taskType === 'local_workflow'
          ? undefined
          : lookupSubagentRunStatus(subagentRunStatuses, undefined, update);
      const status = deriveAgentTaskStatus(update.status, undefined, { durableStatus });
      if (!isSessionStreaming && status !== 'running') continue;
      const primaryKey = update.parentToolUseId ?? update.taskId;
      if (
        seenTaskIds.has(update.taskId) ||
        seenAliasKeys.has(primaryKey) ||
        seenAliasKeys.has(update.taskId)
      ) {
        continue;
      }
      seenTaskIds.add(update.taskId);
      const kind = deriveKind(undefined, update);
      items.push({
        key: update.taskId,
        taskId: update.taskId,
        kind,
        title: deriveTitle(kind, update.provider, update, undefined),
        status,
        provider: update.provider,
        update,
        orderIndex: orphanOrder++,
      });
    }
  }

  const running = items
    .filter((it) => it.status === 'running')
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const completed = items.filter((it) => it.status !== 'running').sort(compareCompleted);
  return { running, completed };
}
