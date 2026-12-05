/**
 * 就地「只看我的提问」开关：一个全局选择，跨任务与 App 重启保留。
 * localStorage 只在打开时写入 true；关闭时移除 key。模块内存值是本窗口
 * 的即时来源，storage 事件负责同步其他窗口。存储不可用时仍可在本窗口切换。
 */

import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'chat.messageNavRail.onlyOwn';
const DEFAULT_ONLY_OWN = false;

let memoryValue: boolean | null = null;
const listeners = new Set<() => void>();

function readPreference(): boolean {
  if (memoryValue !== null) return memoryValue;
  try {
    memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
    return memoryValue;
  } catch {
    return DEFAULT_ONLY_OWN;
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
    } catch {
      // 模块内存已更新；存储不可用时至少保证本窗口的开关可用。
    }
    listeners.forEach(listener => listener());
  }, []);

  useEffect(() => {
    const sync = () => setOnlyOwn(readPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      memoryValue = event.newValue === 'true';
      sync();
    };
    listeners.add(sync);
    window.addEventListener('storage', onStorage);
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
  listeners.clear();
}
