import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'chat.messageNavRail.onlyOwn';
const DEFAULT_ONLY_OWN = false;

let memoryValue: boolean | null = null;
let memoryHasUnpersistedChange = false;
const listeners = new Set<() => void>();

function readPreference(refreshStorage = false): boolean {
  if (memoryValue !== null && (!refreshStorage || memoryHasUnpersistedChange)) return memoryValue;
  try {
    memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
    memoryHasUnpersistedChange = false;
    return memoryValue;
  } catch {
    return memoryValue ?? DEFAULT_ONLY_OWN;
  }
}

export function useMessageNavRailOnlyOwnPreference(): [boolean, (next: boolean) => void] {
  const [onlyOwn, setOnlyOwn] = useState(readPreference);

  const setPreference = useCallback((next: boolean) => {
    memoryValue = next;
    setOnlyOwn(next);
    try {
      if (next) localStorage.setItem(STORAGE_KEY, 'true');
      else localStorage.removeItem(STORAGE_KEY);
      memoryHasUnpersistedChange = false;
    } catch {
      memoryHasUnpersistedChange = true;
    }
    listeners.forEach(listener => listener());
  }, []);

  useEffect(() => {
    const sync = () => setOnlyOwn(readPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      try {
        memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
      } catch {
        memoryValue = event.newValue === 'true';
      }
      memoryHasUnpersistedChange = false;
      sync();
    };
    window.addEventListener('storage', onStorage);
    if (listeners.size === 0) readPreference(true);
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return [onlyOwn, setPreference];
}

export function _resetMessageNavRailOnlyOwnPreferenceForTests(): void {
  memoryValue = null;
  memoryHasUnpersistedChange = false;
  listeners.clear();
}
