import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import {
  indexUniqueReceiptOwners,
  listSessionTasks,
  type SessionTaskItem,
  type SessionTaskLists,
} from './listSessionTasks';
import { readReceiptTaskId } from './unconfirmedCommands';

let cachedTaskLists: {
  messages: readonly (Message | ChatMessage)[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  isSessionStreaming: boolean;
  lists: SessionTaskLists;
} | null = null;

function listSessionTasksCached(input: {
  messages: readonly (Message | ChatMessage)[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  isSessionStreaming: boolean;
}): SessionTaskLists {
  if (
    cachedTaskLists &&
    cachedTaskLists.messages === input.messages &&
    cachedTaskLists.taskUpdates === input.taskUpdates &&
    cachedTaskLists.isSessionStreaming === input.isSessionStreaming
  ) {
    return cachedTaskLists.lists;
  }
  const lists = listSessionTasks(input);
  cachedTaskLists = {
    messages: input.messages,
    taskUpdates: input.taskUpdates,
    isSessionStreaming: input.isSessionStreaming,
    lists,
  };
  return lists;
}

export function hasBashReceiptInMessages(
  focusTaskId: string,
  messages: readonly (Message | ChatMessage)[],
): boolean {
  if (!focusTaskId || messages.length === 0) return false;
  for (const m of messages) {
    if (
      m.role === 'tool_result' &&
      typeof m.content === 'string' &&
      readReceiptTaskId(m.content) === focusTaskId
    ) {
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
  const ownerToolUseId = indexUniqueReceiptOwners(messages, readReceiptTaskId).get(focusTaskId);
  if (!ownerToolUseId) return null;
  const matched = items.filter(
    (it) =>
      it.kind === 'bash' &&
      it.toolUseId === ownerToolUseId &&
      (!it.taskId || it.taskId === focusTaskId),
  );
  if (matched.length !== 1) return null;
  const item = matched[0];
  return item.taskId ? item : { ...item, taskId: focusTaskId };
}

export function resolveTaskFocusTarget(input: {
  focusTaskId: string;
  running: readonly SessionTaskItem[];
  completed: readonly SessionTaskItem[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  messages: readonly (Message | ChatMessage)[];
  kinds?: 'all' | 'bash';
}): { key: string } | null {
  const { focusTaskId, running, completed, taskUpdates, messages, kinds = 'all' } = input;
  if (!focusTaskId) return null;
  const focusable = (it: SessionTaskItem) =>
    (kinds === 'bash' ? it.kind === 'bash' : it.kind === 'workflow' || it.kind === 'bash') &&
    it.taskId === focusTaskId;
  const target = running.find(focusable) ?? completed.find(focusable);
  if (target) return { key: target.key };
  if (taskUpdates?.get(focusTaskId)?.taskType === 'local_bash') {
    return { key: focusTaskId };
  }
  const receiptTarget = findUniqueReceiptBashItem(focusTaskId, messages, [
    ...running,
    ...completed,
  ]);
  return receiptTarget ? { key: focusTaskId } : null;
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
  const { running, completed } = listSessionTasksCached({
    messages,
    taskUpdates,
    isSessionStreaming,
  });
  return (
    resolveTaskFocusTarget({
      focusTaskId: taskId,
      running,
      completed,
      taskUpdates,
      messages,
      kinds: 'bash',
    }) !== null
  );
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
