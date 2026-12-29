import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type UnreadItems = ReadonlyMap<string, string | null>;
type Mark = { version: string; batch: symbol };
const sources = new Map<symbol, UnreadItems>();
const listeners = new Set<() => void>();
let hidden: ReadonlyMap<string, Mark> = new Map();

function publish(next: ReadonlyMap<string, Mark>) {
  hidden = next;
  for (const notify of listeners) notify();
}

subscribeDataOwnerGeneration(() => {
  sources.clear();
  publish(new Map());
});

function collect() {
  const items = new Map<string, string | null>();
  for (const source of sources.values()) {
    for (const [key, version] of source) {
      items.set(key, items.has(key) && items.get(key) !== version ? null : version);
    }
  }
  return items;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useHiddenMarks() {
  return useSyncExternalStore(subscribe, () => hidden, () => hidden);
}

function ownerKey() {
  const owner = getDataOwnerGeneration();
  return JSON.stringify([owner.dataOwnerId, owner.generation]);
}

export function useLocalUnreadSource(items: UnreadItems) {
  const source = useRef(Symbol());
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, ownerKey, ownerKey);
  const marks = useHiddenMarks();
  useLayoutEffect(() => {
    if (owner !== ownerKey() || !getDataOwnerGeneration().dataOwnerId) return;
    sources.set(source.current, items);
    if (!hidden.size) return;
    const current = collect();
    const next = new Map(hidden);
    for (const [key, mark] of hidden) {
      if (current.get(key) !== mark.version) next.delete(key);
    }
    if (next.size !== hidden.size) publish(next);
  }, [items, owner]);
  useLayoutEffect(() => {
    const id = source.current;
    return () => { sources.delete(id); };
  }, []);
  return marks;
}

export function clearLocalUnread() {
  const owner = getDataOwnerGeneration();
  const batch = Symbol();
  const next = new Map(hidden);
  let skipped = 0;
  let cleared = 0;
  for (const [key, version] of collect()) {
    if (!version) {
      skipped++;
    } else if (next.get(key)?.version !== version) {
      next.set(key, { version, batch });
      cleared++;
    }
  }
  if (cleared) publish(next);
  return {
    cleared, skipped,
    undo() {
      if (owner !== getDataOwnerGeneration()) return;
      const remaining = new Map(hidden);
      for (const [key, mark] of hidden) {
        if (mark.batch === batch) remaining.delete(key);
      }
      if (remaining.size !== hidden.size) publish(remaining);
    },
  };
}
