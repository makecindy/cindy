import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type UnreadItems = ReadonlyMap<string, string | null>;
type Mark = { version: string; batch: symbol | null; sources: ReadonlySet<string> };
type Snapshot = { owner: string; sequence: number };
const origins = new WeakMap<object, Snapshot>();
const active = new Map<symbol, { source: string; items: UnreadItems }>();
const latest = new Map<string, number>();
const listeners = new Set<() => void>();
let hidden: ReadonlyMap<string, Mark> = new Map();
let sequence = 0;

function ownerKey() {
  const owner = getDataOwnerGeneration();
  return JSON.stringify([owner.dataOwnerId, owner.generation]);
}

export function unreadSnapshot(value: object): Snapshot {
  const known = origins.get(value);
  if (known) return known;
  const stamp = { owner: ownerKey(), sequence: ++sequence };
  origins.set(value, stamp);
  return stamp;
}

function publish(next: ReadonlyMap<string, Mark>) {
  hidden = next;
  for (const notify of listeners) notify();
}

subscribeDataOwnerGeneration(() => {
  active.clear();
  latest.clear();
  publish(new Map());
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useHiddenMarks() {
  return useSyncExternalStore(subscribe, () => hidden, () => hidden);
}

export function useLocalUnreadSource(
  items: UnreadItems, source: string, stamp: Snapshot, complete = true,
) {
  const sourceId = useRef(Symbol());
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, ownerKey, ownerKey);
  const marks = useHiddenMarks();
  useLayoutEffect(() => {
    const token = sourceId.current;
    if (owner !== ownerKey() || stamp.owner !== owner || !getDataOwnerGeneration().dataOwnerId) {
      active.delete(token);
      return;
    }
    if (stamp.sequence < (latest.get(source) ?? 0)) {
      active.delete(token);
      return;
    }
    latest.set(source, stamp.sequence);
    active.set(token, { source, items });
    if (!complete || !hidden.size) return;
    let next: Map<string, Mark> | undefined;
    for (const [key, mark] of hidden) {
      if (mark.sources.has(source) && mark.batch && !items.has(key)) {
        (next ??= new Map(hidden)).set(key, { ...mark, batch: null });
      }
    }
    if (!next) return;
    for (const [key, mark] of next) {
      if (next.size <= 4096) break;
      if (!mark.batch && !items.has(key)) next.delete(key);
    }
    publish(next);
  }, [items, owner, source, stamp, complete]);
  useLayoutEffect(() => {
    const id = sourceId.current;
    return () => { active.delete(id); };
  }, [source]);
  return marks;
}

export function clearLocalUnread() {
  const owner = ownerKey();
  const batch = Symbol();
  const next = new Map(hidden);
  const events = new Map<string, { sources: Set<string>; version: string | null }>();
  for (const { source, items } of active.values()) {
    for (const [key, version] of items) {
      const prior = events.get(key);
      if (prior) {
        prior.sources.add(source);
        if (prior.version !== version) prior.version = null;
      } else {
        events.set(key, { sources: new Set([source]), version });
      }
    }
  }
  let skipped = 0;
  let cleared = 0;
  for (const [key, { sources, version }] of events) {
    if (!version) {
      skipped++;
    } else if (next.get(key)?.version !== version) {
      next.set(key, { version, batch, sources });
      cleared++;
    }
  }
  if (cleared) publish(next);
  return {
    cleared, skipped,
    undo() {
      if (owner !== ownerKey()) return;
      const remaining = new Map(hidden);
      for (const [key, mark] of hidden) {
        if (mark.batch === batch) remaining.delete(key);
      }
      if (remaining.size !== hidden.size) publish(remaining);
    },
  };
}
