import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useRef } from 'react';
import { TASK_LIST_WIDTH } from './taskListWidth';

const STORAGE_KEY = 'cindy.mobile.android.task-sidebar-width.v1';
const MIN_RESTORABLE_WIDTH = 240;
let storageWrites = Promise.resolve();

function validWidth(width: number): boolean {
  return Number.isInteger(width) && width >= MIN_RESTORABLE_WIDTH && width <= TASK_LIST_WIDTH.max;
}

export function usePersistentTaskSidebarWidth(enabled: boolean, setWidth: (width: number) => void) {
  const touched = useRef(false);
  const restored = useRef(false);

  useEffect(() => {
    if (!enabled || touched.current || restored.current) return;
    let active = true;
    void storageWrites.then(() => AsyncStorage.getItem(STORAGE_KEY)).then((raw) => {
      if (!active || touched.current) return;
      restored.current = true;
      if (raw === null || !/^\d+$/.test(raw)) return;
      const saved = Number(raw);
      if (validWidth(saved)) setWidth(saved);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [enabled, setWidth]);

  const beginResize = useCallback(() => { touched.current = true; }, []);
  const commitWidth = useCallback((next: number) => {
    if (!enabled || !validWidth(next)) return;
    beginResize();
    storageWrites = storageWrites.then(() => AsyncStorage.setItem(STORAGE_KEY, String(next))).catch(() => undefined);
  }, [beginResize, enabled]);

  return { beginResize, commitWidth };
}
