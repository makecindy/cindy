import { useSyncExternalStore } from 'react';

export const VIM_MODE_STORAGE_KEY = 'keyboard.vimMode';

export const VIM_HINTS_ACTIVE_DATASET_KEY = 'vimHintsActive';

export const VIM_MODE_DOM_ATTR = 'data-vim-mode';

const listeners = new Set<() => void>();
let storageBound = false;

function ensureStorageListener(): void {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === VIM_MODE_STORAGE_KEY || event.key === null) {
      listeners.forEach((listener) => listener());
    }
  });
}

export function getVimModeEnabled(): boolean {
  try {
    return localStorage.getItem(VIM_MODE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setVimModeEnabled(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(VIM_MODE_STORAGE_KEY, '1');
    } else {
      localStorage.removeItem(VIM_MODE_STORAGE_KEY);
    }
  } catch {
  }
  listeners.forEach((listener) => listener());
}

export function subscribeVimModeEnabled(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useVimModeEnabled(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    subscribeVimModeEnabled,
    getVimModeEnabled,
    () => false,
  );
  return [enabled, setVimModeEnabled];
}

export function isVimHintsActive(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.body?.dataset?.[VIM_HINTS_ACTIVE_DATASET_KEY] === '1'
  );
}

const pendingClearers = new Set<() => void>();

export function registerComposerVimPendingClearer(clearer: () => void): () => void {
  pendingClearers.add(clearer);
  return () => {
    pendingClearers.delete(clearer);
  };
}

export function clearComposerVimPending(): void {
  pendingClearers.forEach((clearer) => clearer());
}

const hintsDismissers = new Set<() => void>();

export function registerVimHintsDismiss(dismiss: () => void): () => void {
  hintsDismissers.add(dismiss);
  return () => {
    hintsDismissers.delete(dismiss);
  };
}

export function dismissVimHints(): void {
  hintsDismissers.forEach((dismiss) => dismiss());
}
