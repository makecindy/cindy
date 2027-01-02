import { lazy } from 'react';
import { ListTodo } from 'lucide-react';
import type { TFunction } from 'i18next';

import {
  clipBackgroundTaskFocusText,
  MAX_BACKGROUND_TASK_FOCUS_COMMAND_LENGTH,
  MAX_BACKGROUND_TASK_FOCUS_TITLE_LENGTH,
  type BackgroundTaskFocusKind,
} from '../../../../../shared/rightSidebarWindow';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const BackgroundTasksBody = lazy(() =>
  import('./BackgroundTasksBody').then((module) => ({ default: module.BackgroundTasksBody })),
);

export interface BackgroundTasksState {
  focusTaskId?: string | null;
  focusTaskKind?: BackgroundTaskFocusKind | null;
  focusTaskTitle?: string | null;
  focusTaskCommand?: string | null;
}

const DEFAULT_STATE: BackgroundTasksState = {};

function sanitizeFocusState(raw: {
  focusTaskId?: unknown;
  focusTaskKind?: unknown;
  focusTaskTitle?: unknown;
  focusTaskCommand?: unknown;
}): BackgroundTasksState {
  const focusTaskId =
    typeof raw.focusTaskId === 'string' && raw.focusTaskId ? raw.focusTaskId : undefined;
  if (!focusTaskId) return { ...DEFAULT_STATE };
  const focusTaskKind: BackgroundTaskFocusKind | undefined =
    raw.focusTaskKind === 'bash' ? 'bash' : undefined;
  const focusTaskTitle =
    typeof raw.focusTaskTitle === 'string'
      ? clipBackgroundTaskFocusText(raw.focusTaskTitle, MAX_BACKGROUND_TASK_FOCUS_TITLE_LENGTH)
      : undefined;
  const focusTaskCommand =
    typeof raw.focusTaskCommand === 'string'
      ? clipBackgroundTaskFocusText(raw.focusTaskCommand, MAX_BACKGROUND_TASK_FOCUS_COMMAND_LENGTH)
      : undefined;
  return {
    focusTaskId,
    ...(focusTaskKind ? { focusTaskKind } : {}),
    ...(focusTaskTitle ? { focusTaskTitle } : {}),
    ...(focusTaskCommand ? { focusTaskCommand } : {}),
  };
}

function BackgroundTasksTabPillTitle({ t }: { state: BackgroundTasksState; t: TFunction }) {
  return <>{t('rightSidebar.tabs.kinds.backgroundTasks')}</>;
}

function BackgroundTasksTabPillIcon() {
  return <ListTodo size={13} />;
}

const plugin: TabKindPlugin<BackgroundTasksState> = {
  kind: 'background-tasks',
  menu: {
    kind: 'background-tasks',
    labelKey: 'rightSidebar.tabs.kinds.backgroundTasks',
    descriptionKey: 'rightSidebar.tabs.descriptions.backgroundTasks',
    icon: ListTodo,
    order: 17,
    enabled: true,
    singleton: true,
  },
  TabPillTitle: BackgroundTasksTabPillTitle,
  TabPillIcon: BackgroundTasksTabPillIcon,
  TabBody: BackgroundTasksBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  serializeState: (state) => sanitizeFocusState(state),
  hydrateState: (raw): BackgroundTasksState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    return sanitizeFocusState(raw as Record<string, unknown>);
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
