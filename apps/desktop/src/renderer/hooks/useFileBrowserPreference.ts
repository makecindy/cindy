import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'fileBrowser.showIgnoredDirs';
const DEFAULT_SHOW_IGNORED_DIRS = false;
const STORED_ENABLED = 'true';

function parseStored(raw: string | null): { value: boolean; customized: boolean } {
  if (raw === STORED_ENABLED) return { value: true, customized: true };
  if (raw === 'false') return { value: false, customized: true };
  return { value: DEFAULT_SHOW_IGNORED_DIRS, customized: false };
}

let memoryValue: boolean | null = null;
let memoryCustomized: boolean | null = null;

function readPreference(): { value: boolean; customized: boolean } {
  if (memoryValue !== null && memoryCustomized !== null) {
    return { value: memoryValue, customized: memoryCustomized };
  }
  try {
    const parsed = parseStored(localStorage.getItem(STORAGE_KEY));
    memoryValue = parsed.value;
    memoryCustomized = parsed.customized;
    return parsed;
  } catch {
    return { value: DEFAULT_SHOW_IGNORED_DIRS, customized: false };
  }
}

export function getShowIgnoredDirs(): boolean {
  return readPreference().value;
}

const listeners = new Set<() => void>();

export function useFileBrowserPreference(): {
  showIgnoredDirs: boolean;
  isCustomized: boolean;
  setShowIgnoredDirs: (next: boolean) => void;
} {
  const [preference, setPreference] = useState(readPreference);

  const setShowIgnoredDirs = useCallback((next: boolean) => {
    memoryValue = next;
    memoryCustomized = next !== DEFAULT_SHOW_IGNORED_DIRS;
    setPreference({ value: next, customized: memoryCustomized });
    try {
      if (next === DEFAULT_SHOW_IGNORED_DIRS) {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, STORED_ENABLED);
      }
    } catch {
    }
    listeners.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    const sync = () => setPreference(readPreference());
    if (listeners.size === 0) {
      memoryValue = null;
      memoryCustomized = null;
    }
    sync();
    listeners.add(sync);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const next = parseStored(e.newValue);
      memoryValue = next.value;
      memoryCustomized = next.customized;
      sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    showIgnoredDirs: preference.value,
    isCustomized: preference.customized,
    setShowIgnoredDirs,
  };
}

export function _resetFileBrowserPreferenceForTests(): void {
  memoryValue = null;
  memoryCustomized = null;
  listeners.clear();
}
