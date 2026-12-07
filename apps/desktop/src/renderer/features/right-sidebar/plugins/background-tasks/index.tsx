import { lazy } from 'react';
import { ListTodo } from 'lucide-react';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const BackgroundTasksBody = lazy(() =>
  import('./BackgroundTasksBody').then((module) => ({ default: module.BackgroundTasksBody })),
);

export interface BackgroundTasksState {
  focusTaskId?: string | null;
}

const DEFAULT_STATE: BackgroundTasksState = {};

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
  serializeState: (state) =>
    typeof state.focusTaskId === 'string' && state.focusTaskId
      ? { focusTaskId: state.focusTaskId }
      : {},
  hydrateState: (raw): BackgroundTasksState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    return typeof obj.focusTaskId === 'string' && obj.focusTaskId
      ? { focusTaskId: obj.focusTaskId }
      : { ...DEFAULT_STATE };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
