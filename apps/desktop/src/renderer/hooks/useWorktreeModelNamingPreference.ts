import { useCallback, useEffect, useState } from 'react';

export const WORKTREE_MODEL_NAMING_STORAGE_KEY = 'worktree.modelNaming.enabled';
const DEFAULT_ENABLED = false;
const STORED_ENABLED = 'true';

function parseStored(raw: string | null): { value: boolean; customized: boolean } {
  if (raw === STORED_ENABLED) return { value: true, customized: true };
  if (raw === 'false') return { value: false, customized: true };
  return { value: DEFAULT_ENABLED, customized: false };
}

let memoryValue: boolean | null = null;
let memoryCustomized: boolean | null = null;

function readPreference(): { value: boolean; customized: boolean } {
  if (memoryValue !== null && memoryCustomized !== null) {
    return { value: memoryValue, customized: memoryCustomized };
  }
  try {
    const parsed = parseStored(localStorage.getItem(WORKTREE_MODEL_NAMING_STORAGE_KEY));
    memoryValue = parsed.value;
    memoryCustomized = parsed.customized;
    return parsed;
  } catch {
    return { value: DEFAULT_ENABLED, customized: false };
  }
}

export function getWorktreeModelNamingEnabled(): boolean {
  return readPreference().value;
}

const listeners = new Set<() => void>();

export function useWorktreeModelNamingPreference(): {
  enabled: boolean;
  isCustomized: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [preference, setPreference] = useState(readPreference);

  const setEnabled = useCallback((next: boolean) => {
    memoryValue = next;
    memoryCustomized = next !== DEFAULT_ENABLED;
    setPreference({ value: next, customized: memoryCustomized });
    try {
      if (next === DEFAULT_ENABLED) {
        localStorage.removeItem(WORKTREE_MODEL_NAMING_STORAGE_KEY);
      } else {
        localStorage.setItem(WORKTREE_MODEL_NAMING_STORAGE_KEY, STORED_ENABLED);
      }
    } catch {
    }
    listeners.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    const sync = () => setPreference(readPreference());
    listeners.add(sync);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== WORKTREE_MODEL_NAMING_STORAGE_KEY) return;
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
    enabled: preference.value,
    isCustomized: preference.customized,
    setEnabled,
  };
}
