import { useCallback, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  TaskInboxSectionList,
  type TaskInboxSectionListProps,
} from '@/features/cc-agent/sidebar/TaskInboxSectionList';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';

const STORAGE_PREFIX = 'sidebar.botGlance.section.v1';

function readCollapsed(key: string | null): boolean | undefined {
  if (!key) return undefined;
  try {
    const value = localStorage.getItem(key);
    if (value === 'collapsed') return true;
    if (value === 'expanded') return false;
  } catch {
  }
  return undefined;
}

export function BotGlanceSectionList<T>(props: Omit<TaskInboxSectionListProps<T>, 'collapse'>) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = owner.dataOwnerId
    ? sidebarOwnerStorageKey(`${STORAGE_PREFIX}.${props.id}`, owner.dataOwnerId)
    : null;
  const [temporary, setTemporary] = useState<{ owner: typeof owner; collapsed: boolean }>();
  const subscribe = useCallback((onChange: () => void) => {
    if (!key) return () => {};
    const listener = (event: StorageEvent) => {
      if (event.key === key || event.key === null) onChange();
    };
    window.addEventListener('storage', listener);
    return () => window.removeEventListener('storage', listener);
  }, [key]);
  const saved = useSyncExternalStore(subscribe, () => readCollapsed(key));
  const collapsed = temporary?.owner === owner
    ? temporary.collapsed
    : saved ?? props.collapsedByDefault ?? false;

  function setCollapsed(next: boolean) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (key) {
      try {
        localStorage.setItem(key, next ? 'collapsed' : 'expanded');
        setTemporary(undefined);
        window.dispatchEvent(new StorageEvent('storage', { key }));
        return;
      } catch {
      }
    }
    setTemporary({ owner, collapsed: next });
  }

  return <TaskInboxSectionList {...props} collapse={{ collapsed, setCollapsed }} />;
}
