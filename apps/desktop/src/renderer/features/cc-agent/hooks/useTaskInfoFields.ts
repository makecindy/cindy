import { useCallback } from 'react';
import { createSidebarModePreference } from '@/hooks/sidebarModePreference';
import type { TaskListMode } from '@/hooks/useTaskListMode';

import {
  DEFAULT_TASK_INFO_FIELDS,
  TASK_INFO_KEY,
  loadTaskInfoFields,
  nextTaskInfoAfterToggle,
  persistTaskInfoFields,
  type TaskInfoField,
} from './helpers/sidebarFilterCore';

export type { TaskInfoField } from './helpers/sidebarFilterCore';

const useFields = createSidebarModePreference<readonly TaskInfoField[]>(
  TASK_INFO_KEY, loadTaskInfoFields, persistTaskInfoFields,
);

export function useTaskInfoFields(forMode?: TaskListMode) {
  const { value: fields, store } = useFields(forMode);
  const toggleField = useCallback((field: TaskInfoField) => {
    store.set(nextTaskInfoAfterToggle(store.get(), field));
  }, [store]);
  return { fields, toggleField };
}

export { DEFAULT_TASK_INFO_FIELDS };
