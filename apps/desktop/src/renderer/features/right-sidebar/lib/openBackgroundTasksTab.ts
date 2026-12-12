import { addOrFocusSingletonTab, ensureHydrated, getBucket, patchTabState } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';

export async function openBackgroundTasksTab(
  sessionId: string,
  opts?: { focusTaskId?: string },
): Promise<void> {
  const routeResult = await routeSidebarCommand({
    type: 'open-background-tasks-tab',
    sessionId,
    focusTaskId: opts?.focusTaskId ?? null,
  });
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return;
    requestRightSidebarVisibility('open', { sessionId });
    return;
  }
  await ensureHydrated(sessionId);
  const hadExisting = getBucket(sessionId).tabs.some((t) => t.kind === 'background-tasks');
  const tab = await addOrFocusSingletonTab(sessionId, 'background-tasks', {
    focusTaskId: opts?.focusTaskId ?? null,
  });
  if (hadExisting && opts?.focusTaskId) {
    await patchTabState(sessionId, tab.id, (current) => {
      const base =
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)
          : {};
      return { ...base, focusTaskId: opts.focusTaskId };
    });
  }
  requestRightSidebarVisibility('open', { sessionId });
}
