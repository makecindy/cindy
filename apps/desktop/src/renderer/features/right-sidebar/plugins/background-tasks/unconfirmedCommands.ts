import { backgroundBashResultIndicatesRunning } from '@cindy/maker-shared/agent-task';
import { isRemoteExecBackgroundWakeupClientId, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

import type { SessionTaskItem } from './listSessionTasks';

const NONE: ReadonlySet<SessionTaskItem> = new Set();
const TERMINAL_STATUS_TAGS = ['completed', 'failed', 'killed', 'stopped', 'timed_out']
  .map((status) => `<status>${status}</status>`);
const TASK_ID_FIELDS: ReadonlyMap<string | undefined, readonly string[]> = new Map([
  ['BashOutput', ['bash_id', 'task_id', 'shell_id']],
  ['TaskOutput', ['task_id']],
  ['KillShell', ['shell_id', 'task_id', 'bash_id']],
  ['TaskStop', ['task_id', 'shell_id']],
  ['KillBash', ['task_id', 'shell_id']],
]);

interface Launch {
  item: SessionTaskItem;
  taskId?: string;
  settled?: boolean;
  succeeded?: boolean;
  ambiguous?: boolean;
}

interface Query {
  launch: Launch;
  taskId: string;
  toolName?: string;
}

export function readReceiptTaskId(content: string): string | undefined {
  return backgroundBashResultIndicatesRunning('Bash', { run_in_background: true }, content)
    ? /\bID:\s+([\w-]+)/i.exec(content)?.[1]
    : undefined;
}

function readTaskId(call: ChatMessage): string | undefined {
  const fields = TASK_ID_FIELDS.get(call.toolName);
  if (!fields || !call.toolInput || typeof call.toolInput !== 'object') return undefined;
  const input = call.toolInput as Record<string, unknown>;
  const id = fields.map((field) => input[field]).find((value) => value !== undefined && value !== null);
  return typeof id === 'string' ? id : undefined;
}

function taskStopMessageConfirmsEnd(message: string, taskId: string): boolean {
  return message.startsWith(`Successfully stopped task: ${taskId} `)
    || message === `Successfully stopped task: ${taskId}`
    || message.startsWith(`Successfully stopped background command ${taskId} `)
    || message === `Successfully stopped background command ${taskId}`;
}

function confirmsTaskStop(taskId: string, result: string): boolean {
  const trimmed = result.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { message, task_id: stoppedTaskId, task_type: taskType } = parsed as Record<string, unknown>;
      if (typeof message === 'string' && typeof stoppedTaskId === 'string' && typeof taskType === 'string') {
        return stoppedTaskId === taskId && taskStopMessageConfirmsEnd(message, taskId);
      }
    }
  }
  return taskStopMessageConfirmsEnd(result, taskId);
}

function confirmsEnd({ toolName, taskId }: Query, result: string): boolean {
  if (toolName === 'KillShell' || toolName === 'KillBash') {
    return result.startsWith(`Successfully killed background command ${taskId} `)
      || result === `Successfully killed background command ${taskId}`
      || result === `Background command ${taskId} has already finished.`
      || confirmsTaskStop(taskId, result);
  }
  if (toolName === 'TaskStop') {
    return confirmsTaskStop(taskId, result);
  }
  if (!result.startsWith('<status>') && !result.startsWith('<retrieval_status>')) return false;
  const [header] = result.split('<output>', 1);
  return TERMINAL_STATUS_TAGS.some((tag) => header.includes(tag));
}

export function findUnconfirmedCommands(
  completed: readonly SessionTaskItem[],
  messages: readonly ChatMessage[],
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>,
): ReadonlySet<SessionTaskItem> {
  const launches = new Map<string, Launch>();
  for (const item of completed) {
    if (item.kind === 'bash' && item.status === 'completed' && !item.update && item.toolUseId) {
      launches.set(item.toolUseId, { item });
    }
  }
  if (launches.size === 0) return NONE;

  const bashCalls = new Map<string, ChatMessage>();
  const callIds = new Set<string>();
  const receiptOwners = new Map<string, Set<string | undefined>>();
  const latestByTaskId = new Map<string, Launch>();
  const queries = new Map<string, Query>();
  for (const message of messages) {
    if (message.role === 'user') {
      if (!isRemoteExecBackgroundWakeupClientId(message.clientId)) continue;
      if (message.succeededBackgroundCommandIds) {
        for (const id of message.succeededBackgroundCommandIds.split(' ')) {
          const launch = latestByTaskId.get(id);
          if (launch && receiptOwners.get(id)?.size === 1) launch.succeeded = true;
        }
        continue;
      }
      if (message.content.startsWith(UI_ACTION_TRIGGER_PREFIX)) continue;
      for (const [token] of message.content.matchAll(/[\w-]+/g)) {
        const launch = latestByTaskId.get(token);
        if (launch) launch.settled = true;
      }
      continue;
    }
    const { toolUseId } = message;
    const receiptTaskId = message.role === 'tool_result' ? readReceiptTaskId(message.content) : undefined;
    if (receiptTaskId) {
      const owners = receiptOwners.get(receiptTaskId) ?? new Set();
      receiptOwners.set(receiptTaskId, owners.add(toolUseId || undefined));
    }
    if (!toolUseId) continue;
    const launch = launches.get(toolUseId);
    if (message.role === 'tool_use') {
      if (launch && callIds.has(toolUseId)) launch.ambiguous = true;
      callIds.add(toolUseId);
      if (message.toolName === 'Bash') bashCalls.set(toolUseId, message);
      if (launch && message.agentTaskStatus) launch.settled = true;
      const taskId = readTaskId(message);
      const target = taskId ? latestByTaskId.get(taskId) : undefined;
      if (taskId && target) queries.set(toolUseId, { launch: target, taskId, toolName: message.toolName });
      continue;
    }
    if (message.role !== 'tool_result') continue;
    const query = queries.get(toolUseId);
    if (query) {
      if (confirmsEnd(query, message.content)) query.launch.settled = true;
      continue;
    }
    const call = bashCalls.get(toolUseId);
    const taskId = call && backgroundBashResultIndicatesRunning(call.toolName, call.toolInput, message.content)
      ? receiptTaskId
      : undefined;
    if (taskId) latestByTaskId.delete(taskId);
    if (!launch) continue;
    if (taskId) {
      if (launch.taskId && launch.taskId !== taskId) launch.ambiguous = true;
      launch.taskId = taskId;
      latestByTaskId.set(taskId, launch);
    } else {
      launch.settled = true;
    }
  }

  const unconfirmed = new Set<SessionTaskItem>();
  for (const { item, taskId, settled, succeeded, ambiguous } of launches.values()) {
    if (!taskId || settled) continue;
    const update = taskUpdates.get(taskId);
    const confirmed = update?.parentToolUseId
      ? update.parentToolUseId === item.toolUseId
      : !ambiguous && (update ? receiptOwners.get(taskId)?.size === 1 : succeeded);
    if (!confirmed) unconfirmed.add(item);
  }
  return unconfirmed;
}
