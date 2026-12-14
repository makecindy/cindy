import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'terminal.preferCtrlShortcuts';

const listeners = new Set<() => void>();
let storageBound = false;

function ensureStorageListener(): void {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === null) {
      listeners.forEach((listener) => listener());
    }
  });
}

export function getTerminalPreferCtrlShortcuts(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setTerminalPreferCtrlShortcuts(prefer: boolean): void {
  try {
    if (prefer) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, '0');
    }
  } catch {
  }
  listeners.forEach((listener) => listener());
}

export function subscribeTerminalPreferCtrlShortcuts(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTerminalPreferCtrlShortcuts(): [boolean, (prefer: boolean) => void] {
  const prefer = useSyncExternalStore(
    subscribeTerminalPreferCtrlShortcuts,
    getTerminalPreferCtrlShortcuts,
    () => true,
  );
  return [prefer, setTerminalPreferCtrlShortcuts];
}
