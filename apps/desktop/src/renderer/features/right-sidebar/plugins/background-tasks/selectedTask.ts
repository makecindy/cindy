import {
  backgroundBashResultIndicatesRunning,
  isSubagentResultError,
  normalizeAgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';

import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import type { SessionTaskItem } from './listSessionTasks';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function readToolCall(m: Message | ChatMessage): {
  toolName: string;
  toolInput: unknown;
  toolUseId: string | undefined;
} {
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

function readReceiptTaskId(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  return backgroundBashResultIndicatesRunning('Bash', { run_in_background: true }, content)
    ? /\bID:\s+([\w-]+)/i.exec(content)?.[1]
    : undefined;
}

function findUniqueReceiptOwnerToolUseId(
  focusTaskId: string,
  messages: readonly (Message | ChatMessage)[],
): string | undefined {
  const callCounts = new Map<string, number>();
  const taskIdsByToolUseId = new Map<string, Set<string>>();
  const ownersByTaskId = new Map<string, Set<string | null>>();

  for (const m of messages) {
    if (m.role === 'tool_use') {
      const { toolUseId } = readToolCall(m);
      if (toolUseId) callCounts.set(toolUseId, (callCounts.get(toolUseId) ?? 0) + 1);
      continue;
    }
    if (m.role !== 'tool_result') continue;
    const receiptTaskId = readReceiptTaskId(m.content);
    if (!receiptTaskId) continue;
    const toolUseId = typeof m.toolUseId === 'string' && m.toolUseId.length > 0 ? m.toolUseId : null;
    ownersByTaskId.set(
      receiptTaskId,
      (ownersByTaskId.get(receiptTaskId) ?? new Set<string | null>()).add(toolUseId),
    );
    if (toolUseId) {
      taskIdsByToolUseId.set(
        toolUseId,
        (taskIdsByToolUseId.get(toolUseId) ?? new Set<string>()).add(receiptTaskId),
      );
    }
  }

  const owners = ownersByTaskId.get(focusTaskId);
  if (!owners || owners.size !== 1) return undefined;
  const [ownerToolUseId] = owners;
  if (!ownerToolUseId) return undefined;
  if (callCounts.get(ownerToolUseId) !== 1) return undefined;
  if (taskIdsByToolUseId.get(ownerToolUseId)?.size !== 1) return undefined;
  return ownerToolUseId;
}

export function hasBashReceiptInMessages(
  focusTaskId: string,
  messages: readonly (Message | ChatMessage)[],
): boolean {
  if (!focusTaskId || messages.length === 0) return false;
  for (const m of messages) {
    if (m.role === 'tool_result' && readReceiptTaskId(m.content) === focusTaskId) {
      return true;
    }
  }
  return false;
}

export function findUniqueReceiptBashItem(
  focusTaskId: string,
  messages: readonly (Message | ChatMessage)[],
  items: readonly SessionTaskItem[],
): SessionTaskItem | null {
  if (!focusTaskId || messages.length === 0 || items.length === 0) return null;
  const ownerToolUseId = findUniqueReceiptOwnerToolUseId(focusTaskId, messages);
  if (!ownerToolUseId) return null;
  const matched = items.filter(
    (it) =>
      it.kind === 'bash' &&
      it.toolUseId === ownerToolUseId &&
      (!it.taskId || it.taskId === focusTaskId),
  );
  return matched.length === 1 ? matched[0] : null;
}

export function canLocateBashTaskInSession(input: {
  taskId: string;
  messages: readonly (Message | ChatMessage)[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  isSessionStreaming: boolean;
}): boolean {
  const { taskId, messages, taskUpdates, isSessionStreaming } = input;
  if (!taskId) return false;
  if (taskUpdates?.get(taskId)?.taskType === 'local_bash') return true;
  if (messages.length === 0) return false;

  const settledToolUseIds = new Set<string>();
  const resultContentByToolUseId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== 'tool_result') continue;
    if (typeof m.toolUseId === 'string' && m.toolUseId.length > 0) {
      settledToolUseIds.add(m.toolUseId);
      resultContentByToolUseId.set(m.toolUseId, m.content);
    }
  }

  const uniqueReceiptOwner = findUniqueReceiptOwnerToolUseId(taskId, messages);
  const seenAliasKeys = new Set<string>();
  let receiptMatches = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'tool_use') continue;
    const { toolName, toolInput, toolUseId } = readToolCall(msg);
    const isBackgroundBash =
      toolName === 'Bash' && isRecord(toolInput) && toolInput.run_in_background === true;

    const history = 'agentMeta' in msg ? msg.agentMeta : isBackgroundBash ? msg : undefined;
    const persistedStatus = normalizeAgentTaskTerminalStatus(history?.agentTaskStatus);
    const bashResult = isBackgroundBash ? history?.backgroundBashResult : undefined;
    const directUpdate =
      (toolUseId ? taskUpdates?.get(toolUseId) : undefined) ?? taskUpdates?.get(msg.clientId);
    const persistedTaskId =
      !directUpdate &&
      persistedStatus &&
      bashResult &&
      typeof bashResult.taskId === 'string' &&
      /^[\w-]{1,128}$/.test(bashResult.taskId)
        ? bashResult.taskId
        : undefined;

    if (!isBackgroundBash) {
      if (directUpdate || toolName === 'Workflow') {
        const aliasKeys = [toolUseId, directUpdate?.taskId, directUpdate?.parentToolUseId].filter(
          (k): k is string => typeof k === 'string' && k.length > 0,
        );
        if (aliasKeys.some((k) => seenAliasKeys.has(k))) continue;
        for (const k of aliasKeys) seenAliasKeys.add(k);
      }
      continue;
    }

    let settled = toolUseId !== undefined && settledToolUseIds.has(toolUseId);
    let resultContent: unknown =
      settled && toolUseId ? resultContentByToolUseId.get(toolUseId) : undefined;
    for (let j = i + 1; !settled && j < messages.length && messages[j].role === 'tool_result'; j++) {
      const resultToolUseId = messages[j].toolUseId;
      if (typeof resultToolUseId !== 'string' || resultToolUseId.length === 0) {
        settled = true;
        resultContent = messages[j].content;
      }
    }

    const hasUpdate = Boolean(directUpdate || persistedTaskId);
    if (!hasUpdate && !persistedStatus) {
      if (isSessionStreaming && !settled) continue;
      if (typeof resultContent === 'string' && isSubagentResultError(resultContent)) continue;
    }

    const effectiveTaskId = directUpdate?.taskId ?? persistedTaskId;
    const aliasKeys = [toolUseId, effectiveTaskId, directUpdate?.parentToolUseId].filter(
      (k): k is string => typeof k === 'string' && k.length > 0,
    );
    if (aliasKeys.some((k) => seenAliasKeys.has(k))) continue;
    for (const k of aliasKeys) seenAliasKeys.add(k);

    if (directUpdate && directUpdate.taskType && directUpdate.taskType !== 'local_bash') continue;
    if (effectiveTaskId === taskId) return true;
    if (!effectiveTaskId && uniqueReceiptOwner && toolUseId === uniqueReceiptOwner) {
      receiptMatches += 1;
    }
  }

  return receiptMatches === 1;
}

export function bashTaskItemFromUpdate(update: AgentTaskUpdate): SessionTaskItem {
  return {
    key: update.taskId,
    taskId: update.taskId,
    kind: 'bash',
    title: update.title ?? '',
    status: update.status,
    provider: update.provider,
    update,
    orderIndex: -1,
  };
}

export function resolveSelectedTaskItem(input: {
  selectedKey: string | null;
  running: readonly SessionTaskItem[];
  completed: readonly SessionTaskItem[];
  synthetic: SessionTaskItem | null;
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  messages?: readonly (Message | ChatMessage)[];
}): SessionTaskItem | null {
  const { selectedKey, running, completed, synthetic, taskUpdates, messages } = input;
  if (!selectedKey) return null;
  const listed =
    running.find((it) => it.key === selectedKey) ?? completed.find((it) => it.key === selectedKey);
  if (listed) return listed;
  const update = taskUpdates.get(selectedKey);
  if (update?.taskType === 'local_bash') return bashTaskItemFromUpdate(update);
  const all = [...running, ...completed];
  const launched = all.filter((it) => it.kind === 'bash' && it.toolUseId === selectedKey);
  if (launched.length === 1) return launched[0];
  if (messages && messages.length > 0) {
    const byReceipt = findUniqueReceiptBashItem(selectedKey, messages, all);
    if (byReceipt) return byReceipt;
  }
  return synthetic?.key === selectedKey ? synthetic : null;
}
