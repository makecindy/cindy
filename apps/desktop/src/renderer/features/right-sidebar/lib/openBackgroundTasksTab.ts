import {
  clipBackgroundTaskFocusText,
  MAX_BACKGROUND_TASK_FOCUS_COMMAND_LENGTH,
  MAX_BACKGROUND_TASK_FOCUS_TITLE_LENGTH,
  type BackgroundTaskFocusKind,
} from '../../../../shared/rightSidebarWindow';
import { captureSidebarSelection, requestRevealSessionTab } from '../globalTabs';
import { addOrFocusSingletonTab, ensureHydrated, getBucket, patchTabState } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';

export interface OpenBackgroundTasksTabOptions {
  focusTaskId?: string;
  focusTaskKind?: BackgroundTaskFocusKind;
  focusTaskTitle?: string;
  focusTaskCommand?: string;
  isTargetCurrent?: (sessionId: string) => boolean;
}

export async function openBackgroundTasksTab(
  sessionId: string,
  opts?: OpenBackgroundTasksTabOptions,
): Promise<void> {
  const focusTaskId = opts?.focusTaskId ?? null;
  const focusTaskKind = opts?.focusTaskKind ?? null;
  const focusTaskTitle =
    typeof opts?.focusTaskTitle === 'string'
      ? clipBackgroundTaskFocusText(opts.focusTaskTitle, MAX_BACKGROUND_TASK_FOCUS_TITLE_LENGTH) ??
        null
      : null;
  const focusTaskCommand =
    typeof opts?.focusTaskCommand === 'string'
      ? clipBackgroundTaskFocusText(
          opts.focusTaskCommand,
          MAX_BACKGROUND_TASK_FOCUS_COMMAND_LENGTH,
        ) ?? null
      : null;
  const selectionCurrent = captureSidebarSelection();
  const canReveal = () => selectionCurrent() && (opts?.isTargetCurrent?.(sessionId) ?? true);
  const routeResult = await routeSidebarCommand({
    type: 'open-background-tasks-tab',
    sessionId,
    focusTaskId,
    ...(focusTaskKind ? { focusTaskKind } : {}),
    ...(focusTaskTitle ? { focusTaskTitle } : {}),
    ...(focusTaskCommand ? { focusTaskCommand } : {}),
  });
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return;
    requestRightSidebarVisibility('open', { sessionId });
    return;
  }
  await ensureHydrated(sessionId);
  const hadExisting = getBucket(sessionId).tabs.some((t) => t.kind === 'background-tasks');
  const focusState = {
    focusTaskId,
    focusTaskKind,
    focusTaskTitle,
    focusTaskCommand,
  };
  const tab = await addOrFocusSingletonTab(sessionId, 'background-tasks', focusState);
  if (hadExisting && opts?.focusTaskId) {
    await patchTabState(sessionId, tab.id, (current) => {
      const base =
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)
          : {};
      return { ...base, ...focusState };
    });
  }
  if (canReveal()) requestRevealSessionTab(sessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId });
}
