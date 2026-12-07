/**
 * 就地「只看我的提问」开关：一个全局选择，跨任务与 App 重启保留。
 * localStorage 只在打开时写入 true；关闭时移除 key。模块内存值是本窗口
 * 的即时来源，storage 事件负责同步其他窗口。存储不可用时仍可在本窗口切换。
 */

import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'chat.messageNavRail.onlyOwn';
const DEFAULT_ONLY_OWN = false;

let memoryValue: boolean | null = null;
/** 最近一次本窗口的偏好写入失败；重挂载时保留内存值，直到写入成功或收到跨窗变更。 */
let memoryHasUnpersistedChange = false;
const listeners = new Set<() => void>();

function readPreference(refreshStorage = false): boolean {
  if (memoryValue !== null && (!refreshStorage || memoryHasUnpersistedChange)) return memoryValue;
  try {
    memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
    memoryHasUnpersistedChange = false;
    return memoryValue;
  } catch {
    // 监听空档可能让缓存过期；存储不可用时保留最后的内存选择，避免开关回跳。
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
      // 模块内存已更新；存储不可用时至少保证本窗口的开关可用。
      memoryHasUnpersistedChange = true;
    }
    listeners.forEach(listener => listener());
  }, []);

  useEffect(() => {
    const sync = () => setOnlyOwn(readPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      try {
        // Events may be queued while this renderer writes its own newer value;
        // use current storage instead of letting an old payload roll memory back.
        memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
      } catch {
        // Keep cross-window updates usable when storage itself cannot be read.
        memoryValue = event.newValue === 'true';
      }
      memoryHasUnpersistedChange = false;
      sync();
    };
    window.addEventListener('storage', onStorage);
    // 首个监听者可能错过其他窗口在监听空档里发出的 storage 事件，因此补读存储；
    // 若存储不可用，readPreference 会保留最后的内存值。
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

/** 测试专用：清空模块级缓存，下一次挂载从 localStorage 重新读取。 */
export function _resetMessageNavRailOnlyOwnPreferenceForTests(): void {
  memoryValue = null;
  memoryHasUnpersistedChange = false;
  listeners.clear();
}
