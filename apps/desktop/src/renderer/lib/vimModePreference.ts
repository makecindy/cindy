import { useSyncExternalStore } from 'react';

/**
 * 是否启用 Vim 模式（全局 `f` 快速导航 + 聊天输入框 Normal 模式编辑）。
 *
 * 遵守 override-only 契约：默认关闭（false），不落盘；仅显式开启时写 '1'，
 * 关闭回默认时删除存储键。跨窗口通过 storage 事件实时同步。
 */
export const VIM_MODE_STORAGE_KEY = 'keyboard.vimMode';

/** 挂载在 document.body.dataset 上的旗标：Vimium 快速导航提示层激活时为 '1'。 */
export const VIM_HINTS_ACTIVE_DATASET_KEY = 'vimHintsActive';

/** 挂载在编辑器 DOM 上的属性名：'normal' | 'insert'，供全局 `f` 触发判据读取。 */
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
    // Ignore storage write errors in restricted contexts.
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

/**
 * 编辑器挂起 Vim 命令（如 `d`/`y`/`c`/计数）的清理回调注册表。
 * 全局捕获层接管 `f` / `?` / 滚动时调用，避免退出提示层后残留挂起操作符误删文本。
 */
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

/**
 * 提示浮层关闭回调注册表：当早于 `VimiumHintOverlay` 注册的 `useAppShortcut`
 * （含 `stopImmediate: true`）在提示激活态下直接消费 `Ctrl+K` / `⌘K` 等快捷键时，
 * 同步关闭提示浮层，避免浮层残留。
 */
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
