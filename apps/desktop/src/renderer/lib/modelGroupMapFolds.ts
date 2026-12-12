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
    current = new Set();
  }
  return current;
}

function write(next: ReadonlySet<string>): void {
  current = next;
  try {
    if (next.size === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify([...next].slice(-LIMIT)));
  } catch { }
  for (const listener of listeners) listener();
}

export function resetModelGroupMapFoldsForTest(): void {
  current = null;
}

export function useModelGroupMapFolds(): {
  collapsed: ReadonlySet<string>;
  toggle(id: string): void;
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
