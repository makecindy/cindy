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
  const resizing = useRef(false);
  const deferredRestore = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled || touched.current || restored.current) return;
    let active = true;
    void storageWrites.then(() => AsyncStorage.getItem(STORAGE_KEY)).then((raw) => {
      if (!active || touched.current) return;
      restored.current = true;
      if (raw === null || !/^\d+$/.test(raw)) return;
      const saved = Number(raw);
      if (!validWidth(saved)) return;
      if (resizing.current) deferredRestore.current = saved;
      else setWidth(saved);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [enabled, setWidth]);

  const beginResize = useCallback(() => { resizing.current = true; }, []);
  const chooseWidth = useCallback(() => {
    touched.current = true;
    resizing.current = false;
    deferredRestore.current = null;
  }, []);
  const abandonResize = useCallback(() => {
    resizing.current = false;
    const saved = deferredRestore.current;
    deferredRestore.current = null;
    if (saved !== null && !touched.current) setWidth(saved);
  }, [setWidth]);
  const commitWidth = useCallback((next: number) => {
    if (!enabled || !validWidth(next)) return;
    chooseWidth();
    storageWrites = storageWrites.then(() => AsyncStorage.setItem(STORAGE_KEY, String(next))).catch(() => undefined);
  }, [chooseWidth, enabled]);

  return { beginResize, chooseWidth, abandonResize, commitWidth };
}
