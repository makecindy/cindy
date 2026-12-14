const taskStatuses = ['running', 'awaiting', 'error', 'done', 'idle'] as const;
export type PluginObserveTaskStatus = typeof taskStatuses[number];
export const isPluginObserveTaskStatus = (value: unknown): value is PluginObserveTaskStatus =>
  taskStatuses.some(status => status === value);

export type PluginSessionStatus = { id: string; status: PluginObserveTaskStatus };
export const SESSION_STATUS_PROJECTION = 'sidebar-status';

export function parseSessionStatusIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) return null;
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== 'string' || !id.trim() || id.length > 256 || id.includes('::') || /[\u0000-\u001f\u007f]/.test(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

export interface PluginObserveTask {
  id: string;
  title: string;
  agentKind: string;
  archived: boolean;
  status: PluginObserveTaskStatus;
  lastActivityAt: number;
}
