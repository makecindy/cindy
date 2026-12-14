import type { AgentEvent, AgentKind } from '@cindy/maker-core';

const EXEC_PREFIX = 'mcp__cindy_exec__';
const EXEC_TOOLS = new Set(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'WebFetch']);

export function builtinToolName(name: unknown): string | null {
  if (typeof name !== 'string' || !name.startsWith(EXEC_PREFIX)) return null;
  const builtin = name.slice(EXEC_PREFIX.length);
  return EXEC_TOOLS.has(builtin) ? builtin : null;
}

function renameField(data: unknown, field: string): unknown {
  if (!data || typeof data !== 'object') return data;
  const record = data as Record<string, unknown>;
  const builtin = builtinToolName(record[field]);
  return builtin ? { ...record, [field]: builtin } : data;
}

export function mapClaudeHostedEvent(event: AgentEvent): AgentEvent {
  switch (event.type) {
    case 'tool_use':
      return { ...event, data: renameField(event.data, 'toolName') };
    case 'agent_task_update':
      return { ...event, data: renameField(event.data, 'lastToolName') };
    case 'interaction_request':
      return { ...event, data: renameField(event.data, 'toolName') };
    default:
      return event;
  }
}

export function remoteAgentEventMapper(kind: AgentKind): ((event: AgentEvent) => AgentEvent) | undefined {
  return kind === 'claude-code' ? mapClaudeHostedEvent : undefined;
}
