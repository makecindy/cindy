import { useCallback, useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_READER_DISPLAY,
  createReaderStorageMonitor,
  isDefaultReaderDisplay,
  normalizeReaderDisplay,
  parseReaderDisplay,
  type ReaderDisplay,
} from '@cindy/maker-shared/reader-display';

export const READER_DISPLAY_STORAGE_KEY = 'cindy.mobile.reader-display.v1';

const storage = createReaderStorageMonitor((level, message) => console[level](`[reader-display] ${message}`));
let current: ReaderDisplay = DEFAULT_READER_DISPLAY;
let loaded: Promise<void> | undefined;
let changed = false;
let writes = Promise.resolve();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => current;

function load(): Promise<void> {
  return (loaded ??= AsyncStorage.getItem(READER_DISPLAY_STORAGE_KEY)
    .then((raw) => {
      storage.succeeded('read');
      if (changed) return;
      current = parseReaderDisplay(raw);
      notify();
    })
    .catch((error: unknown) => storage.failed('read', error)));
}

export function updateReaderDisplay(patch: Partial<ReaderDisplay>): Promise<void> {
  changed = true;
  const next = normalizeReaderDisplay({ ...current, ...patch });
  current = next;
  notify();
  writes = writes
    .then(() =>
      isDefaultReaderDisplay(next)
        ? AsyncStorage.removeItem(READER_DISPLAY_STORAGE_KEY)
        : AsyncStorage.setItem(READER_DISPLAY_STORAGE_KEY, JSON.stringify(next)),
    )
    .then(() => storage.succeeded('write'))
    .catch((error: unknown) => storage.failed('write', error));
  return writes;
}

export function useReaderDisplay() {
  const display = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    void load();
  }, []);
  const update = useCallback((patch: Partial<ReaderDisplay>) => {
    void updateReaderDisplay(patch);
  }, []);
  return { display, update };
}
