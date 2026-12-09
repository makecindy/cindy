import type { MakerMemoryTaskLocation } from '../../../shared/makerMemoryEntries';

export const MEMORY_ENTRIES_PANEL = 'memory';
export const MEMORY_ENTRIES_TASK_PARAM = 'memoryTask';
export const MEMORY_ENTRIES_HOST_PARAM = 'memoryHost';
export const MEMORY_ENTRIES_ENTRY_PARAM = 'memoryEntry';
export const MEMORY_ENTRIES_PARAMS = [
  MEMORY_ENTRIES_TASK_PARAM,
  MEMORY_ENTRIES_HOST_PARAM,
  MEMORY_ENTRIES_ENTRY_PARAM,
] as const;

export function memoryEntriesRoute(
  task?: MakerMemoryTaskLocation | null,
  entry?: string | null,
): string {
  const search = new URLSearchParams({ tab: 'personalization', openPanel: MEMORY_ENTRIES_PANEL });
  if (task?.workingDir) {
    search.set(MEMORY_ENTRIES_TASK_PARAM, task.workingDir);
    if (task.remoteHostId) search.set(MEMORY_ENTRIES_HOST_PARAM, task.remoteHostId);
  }
  if (entry) {
    search.set(MEMORY_ENTRIES_ENTRY_PARAM, entry);
  }
  return `/settings?${search.toString()}`;
}

export function readMemoryEntriesTask(search: URLSearchParams): MakerMemoryTaskLocation | null {
  const workingDir = search.get(MEMORY_ENTRIES_TASK_PARAM);
  return workingDir ? { workingDir, remoteHostId: search.get(MEMORY_ENTRIES_HOST_PARAM) } : null;
}

export function readMemoryEntriesEntry(search: URLSearchParams): string | null {
  const entry = search.get(MEMORY_ENTRIES_ENTRY_PARAM);
  return entry ? entry : null;
}
