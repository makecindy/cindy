import { useCallback, useEffect, useState } from 'react';

export type BotPendingTaskOpenTarget = 'split' | 'main';

export const BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY = 'bots.sidebar.pendingTaskOpenTarget';
export const DEFAULT_BOT_PENDING_TASK_OPEN_TARGET: BotPendingTaskOpenTarget = 'split';

function parseTarget(raw: string | null): BotPendingTaskOpenTarget | null {
  return raw === 'split' || raw === 'main' ? raw : null;
}

let memoryFallback: BotPendingTaskOpenTarget | null = null;
let storageWriteFailed = false;
const listeners = new Set<() => void>();

export function getBotPendingTaskOpenTarget(): BotPendingTaskOpenTarget {
  if (storageWriteFailed && memoryFallback !== null) {
    return memoryFallback;
  }
  try {
    const parsed = parseTarget(localStorage.getItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY));
    memoryFallback = parsed ?? DEFAULT_BOT_PENDING_TASK_OPEN_TARGET;
    return memoryFallback;
  } catch {
    return memoryFallback ?? DEFAULT_BOT_PENDING_TASK_OPEN_TARGET;
  }
}

export function setBotPendingTaskOpenTarget(next: BotPendingTaskOpenTarget): void {
  memoryFallback = next;
  try {
    if (next === DEFAULT_BOT_PENDING_TASK_OPEN_TARGET) {
      localStorage.removeItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY);
    } else {
      localStorage.setItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY, next);
    }
    storageWriteFailed = false;
  } catch {
    storageWriteFailed = true;
    memoryFallback = next;
  }
  listeners.forEach((listener) => listener());
}

export function useBotPendingTaskOpenTargetPreference(): {
  target: BotPendingTaskOpenTarget;
  isCustomized: boolean;
  setTarget: (next: BotPendingTaskOpenTarget) => void;
} {
  const [target, setLocal] = useState<BotPendingTaskOpenTarget>(getBotPendingTaskOpenTarget);

  const setTarget = useCallback((next: BotPendingTaskOpenTarget) => {
    setBotPendingTaskOpenTarget(next);
  }, []);

  useEffect(() => {
    const sync = () => setLocal(getBotPendingTaskOpenTarget());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY) return;
      storageWriteFailed = false;
      memoryFallback = parseTarget(event.newValue) ?? DEFAULT_BOT_PENDING_TASK_OPEN_TARGET;
      sync();
    };
    listeners.add(sync);
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    target,
    isCustomized: target !== DEFAULT_BOT_PENDING_TASK_OPEN_TARGET,
    setTarget,
  };
}

export function _resetBotPendingTaskOpenTargetPreferenceForTests(): void {
  memoryFallback = null;
  storageWriteFailed = false;
  listeners.clear();
}
