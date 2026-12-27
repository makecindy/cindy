export const IM_EXISTING_TASKS_MAX = 500;

export interface ImExistingTask {
  sessionId: string;
  title: string;
  channel: string;
  personal: boolean;
  workspace: string | null;
  followsDefault: boolean;
}

export interface ImExistingTasksView {
  tasks: ImExistingTask[];
}

export interface ImExistingTasksFollowResult extends ImExistingTasksView {
  changed: number;
}

export function parseImExistingTaskIds(value: unknown): string[] {
  const ids = value !== null && typeof value === 'object' ? (value as { sessionIds?: unknown }).sessionIds : undefined;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > IM_EXISTING_TASKS_MAX
    || !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200)) {
    throw new Error('invalid IM task ids');
  }
  return [...new Set(ids)];
}
