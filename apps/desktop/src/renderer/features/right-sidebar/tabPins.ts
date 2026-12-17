import { useMemo, useSyncExternalStore } from 'react';
import type { TabState } from './types';

const fallback = new Map<string, string>();
const changed = 'right-sidebar-pins-changed';

function read(key: string): string {
  if (fallback.has(key)) return fallback.get(key)!;
  try {
    return window.localStorage.getItem(key) ?? '[]';
  } catch {
    return '[]';
  }
}

function parse(raw: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === 'string'));
  } catch {
    return new Set();
  }
  return new Set();
}

function storageKey(sessionId: string | null) {
  return 'right-sidebar-pins-v1:' + sessionId;
}

export function isTabPinned(sessionId: string, id: string) {
  return parse(read(storageKey(sessionId))).has(id);
}

export function partitionTabs(tabs: readonly TabState[], ids: ReadonlySet<string>) {
  const fixedTabs: TabState[] = [];
  const regularTabs: TabState[] = [];
  for (const tab of tabs) {
    const group = ids.has(tab.id) ? fixedTabs : regularTabs;
    group.push(tab);
  }
  return { fixedTabs, regularTabs };
}

export function tabStripOrder(sessionId: string | null, tabs: readonly TabState[], globalTabs: readonly TabState[]) {
  const { fixedTabs, regularTabs } = partitionTabs(tabs, parse(read(storageKey(sessionId))));
  return [...fixedTabs, ...globalTabs, ...regularTabs];
}

function subscribe(update: () => void) {
  window.addEventListener(changed, update);
  window.addEventListener('storage', update);
  return () => {
    window.removeEventListener(changed, update);
    window.removeEventListener('storage', update);
  };
}

export function useTabPins(sessionId: string | null) {
  const key = storageKey(sessionId);
  const raw = useSyncExternalStore(subscribe, () => read(key));
  const ids = useMemo(() => parse(raw), [raw]);
  function toggle(id: string) {
    const next = parse(read(key));
    if (!next.delete(id)) next.add(id);
    const value = JSON.stringify([...next]);
    try {
      if (next.size) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
      fallback.delete(key);
    } catch {
      fallback.set(key, value);
    }
    window.dispatchEvent(new Event(changed));
  }
  return { ids, toggle };
}
