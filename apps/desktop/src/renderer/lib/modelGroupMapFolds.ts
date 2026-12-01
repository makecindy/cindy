/**
 * 智能路由关系图里哪些格子被用户收起了(2026-11-30 用户要求：模型多的时候让用户自己整理想怎么看)。
 * 只是这台电脑上的界面偏好：存在 localStorage，不进配置、不同步；存的是格子的 id(路由、来源、电脑)，不含凭证。
 * 默认都展开；格子没了(路由删了、来源换了)它的记录留着也不起作用，超过上限时丢掉最早的。
 */
import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.modelGroups.map.collapsed';
const LIMIT = 300;
const NONE: ReadonlySet<string> = new Set();

let current: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

function read(): ReadonlySet<string> {
  if (current) return current;
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    current = new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(-LIMIT) : []);
  } catch {
    // 存储读不了(被禁用、内容坏了)：按都展开，这次会话里照样能收起。
    current = new Set();
  }
  return current;
}

function write(next: ReadonlySet<string>): void {
  current = next;
  try {
    if (next.size === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify([...next].slice(-LIMIT)));
  } catch { /* 存不下只影响下次打开时是否记得。 */ }
  for (const listener of listeners) listener();
}

/** 测试用：丢掉内存里的那一份，下次从存储重读。 */
export function resetModelGroupMapFoldsForTest(): void {
  current = null;
}

export function useModelGroupMapFolds(): {
  collapsed: ReadonlySet<string>;
  /** 收起或展开一格。 */
  toggle(id: string): void;
  /** 把这些格子都收起；给空的就是全部展开。 */
  setAll(ids: readonly string[]): void;
} {
  const collapsed = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    read,
    () => NONE,
  );
  const toggle = useCallback((id: string) => {
    const next = new Set(read());
    if (!next.delete(id)) next.add(id);
    write(next);
  }, []);
  const setAll = useCallback((ids: readonly string[]) => write(new Set(ids)), []);
  return { collapsed, toggle, setAll };
}
