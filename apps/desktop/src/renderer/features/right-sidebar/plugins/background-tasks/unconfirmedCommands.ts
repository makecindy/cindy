import { backgroundBashResultIndicatesRunning } from '@cindy/maker-shared/agent-task';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

import type { SessionTaskItem } from './listSessionTasks';

const NONE: ReadonlySet<SessionTaskItem> = new Set();
const TERMINAL_STATUS_TAGS = ['completed', 'failed', 'killed', 'stopped', 'timed_out']
  .map((status) => `<status>${status}</status>`);
const TASK_ID_FIELDS: ReadonlyMap<string | undefined, string> = new Map([
  ['BashOutput', 'bash_id'],
  ['TaskOutput', 'task_id'],
  ['KillShell', 'shell_id'],
]);

interface Launch {
  item: SessionTaskItem;
  taskId?: string;
  settled?: boolean;
}

interface Query {
  launch: Launch;
  taskId: string;
  toolName?: string;
}

function readTaskId(call: ChatMessage): string | undefined {
  const field = TASK_ID_FIELDS.get(call.toolName);
  if (!field || !call.toolInput || typeof call.toolInput !== 'object') return undefined;
  const id = (call.toolInput as Record<string, unknown>)[field];
  return typeof id === 'string' ? id : undefined;
}

function confirmsEnd({ toolName, taskId }: Query, result: string): boolean {
  if (toolName === 'KillShell') {
    return result.startsWith(`Successfully killed background command ${taskId} `)
      || result === `Successfully killed background command ${taskId}`
      || result === `Background command ${taskId} has already finished.`;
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
  const latestByTaskId = new Map<string, Launch>();
  const queries = new Map<string, Query>();
  for (const message of messages) {
    if (message.role === 'user') {
      if (!isRemoteExecBackgroundWakeupClientId(message.clientId)) continue;
      for (const [token] of message.content.matchAll(/[\w-]+/g)) {
        const launch = latestByTaskId.get(token);
        if (launch) launch.settled = true;
      }
      continue;
    }
    const { toolUseId } = message;
    if (!toolUseId) continue;
    const launch = launches.get(toolUseId);
    if (message.role === 'tool_use') {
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
      ? /\bID:\s+([\w-]+)/i.exec(message.content)?.[1]
      : undefined;
    if (taskId) latestByTaskId.delete(taskId);
    if (!launch) continue;
    if (taskId) {
      launch.taskId = taskId;
      latestByTaskId.set(taskId, launch);
    } else {
      launch.settled = true;
    }
  }

  const unconfirmed = new Set<SessionTaskItem>();
  for (const { item, taskId, settled } of launches.values()) {
    if (!taskId || settled) continue;
    const update = taskUpdates.get(taskId);
    if (!update || (update.parentToolUseId && update.parentToolUseId !== item.toolUseId)) unconfirmed.add(item);
  }
  return unconfirmed;
}
