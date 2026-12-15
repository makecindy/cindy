import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'bots.chat.showReplyTarget';

let memoryValue: boolean | null = null;
const listeners = new Set<() => void>();

function readPreference(): boolean {
  if (memoryValue !== null) return memoryValue;
  try {
    memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
    return memoryValue;
  } catch {
    return false;
  }
}

export function useBotReplyTargetPreference(): { enabled: boolean; setEnabled: (next: boolean) => void } {
  const [enabled, setLocal] = useState(readPreference);

  const setEnabled = useCallback((next: boolean) => {
    memoryValue = next;
    setLocal(next);
    try {
      if (next) localStorage.setItem(STORAGE_KEY, 'true');
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
    }
    listeners.forEach((listener) => listener());
  }, []);

  useEffect(() => {
    const sync = () => setLocal(readPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEY) return;
      memoryValue = null;
      sync();
    };
    listeners.add(sync);
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return { enabled, setEnabled };
}
