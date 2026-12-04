import { useSyncExternalStore } from 'react';

/**
 * 焦点位于内置终端 (.xterm) 时，是否将 Ctrl 组合快捷键优先透传给终端
 * （Shell / Vim / Tmux 的 Ctrl+B / C / E / K / N / F / R 等），仅保留显式
 * 跳出键（如 Ctrl+`）。
 *
 * 遵守 override-only 契约：默认 true 不落盘；仅显式关闭时写 '0'，恢复默认删 key。
 */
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
    // Ignore storage write errors in restricted contexts.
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
