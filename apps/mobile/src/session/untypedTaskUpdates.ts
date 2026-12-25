import type { AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import type { RemoteMessage } from '@/session/types';

const TASK_TYPE_BY_TOOL_NAME: ReadonlyMap<string, string> = new Map([
  ['Bash', 'local_bash'],
  ['PowerShell', 'local_bash'],
  ['Workflow', 'local_workflow'],
]);

const resolvedUpdates = new WeakMap<AgentTaskUpdate, AgentTaskUpdate>();

function isUntypedClaudeUpdate(update: AgentTaskUpdate): boolean {
  return update.provider === 'claude-code' && !update.taskType && Boolean(update.parentToolUseId);
}

export function resolveUntypedTaskUpdates(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  messageSources: () => Iterable<readonly RemoteMessage[]>,
): ReadonlyMap<string, AgentTaskUpdate> | undefined {
  if (!taskUpdates) return taskUpdates;
  const untyped = new Set([...taskUpdates.values()].filter(isUntypedClaudeUpdate));
  if (untyped.size === 0) return taskUpdates;
  const pending = new Map<string, AgentTaskUpdate>();
  for (const update of untyped) {
    if (!resolvedUpdates.has(update)) pending.set(update.parentToolUseId!, update);
  }
  if (pending.size > 0) resolveFromToolCalls(pending, messageSources());
  let next: Map<string, AgentTaskUpdate> | undefined;
  for (const [key, update] of taskUpdates) {
    const resolved = resolvedUpdates.get(update);
    if (!resolved || resolved === update) continue;
    next ??= new Map(taskUpdates);
    next.set(key, resolved);
  }
  return next ?? taskUpdates;
}

function resolveFromToolCalls(
  pending: Map<string, AgentTaskUpdate>,
  messageSources: Iterable<readonly RemoteMessage[]>,
): void {
  for (const messages of messageSources) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'tool_use' || (message.toolUseId && !pending.has(message.toolUseId))) continue;
      const tool = parseMessageToolUse(message);
      const update = tool.toolUseId ? pending.get(tool.toolUseId) : undefined;
      if (!update) continue;
      const taskType = tool.acp || tool.mcpToolName ? undefined : TASK_TYPE_BY_TOOL_NAME.get(tool.toolName);
      const title = update.title ?? (taskType === 'local_bash' ? readCommandTitle(tool.input) : undefined);
      resolvedUpdates.set(update, taskType ? { ...update, taskType, ...(title ? { title } : {}) } : update);
      pending.delete(tool.toolUseId!);
      if (pending.size === 0) return;
    }
  }
}

function readCommandTitle(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { description, command } = input as Record<string, unknown>;
  return [description, command].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
}
