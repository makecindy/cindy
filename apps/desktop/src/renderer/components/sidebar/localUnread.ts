import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { observeLocalReads, ownerKey, type UnreadSnapshot } from '@/lib/unreadSnapshot';
export { unreadSnapshot } from '@/lib/unreadSnapshot';

export type UnreadItems = ReadonlyMap<string, string | null>;
export type ReadEvidence = {
  positions: Map<string, { scope: string; through: bigint }>;
  watermarks: Map<string, bigint>;
};
type Mark = { version: string; batch: symbol; position?: { scope: string; through: bigint } };
const active = new Map<symbol, { items: UnreadItems; evidence?: ReadEvidence }>();
const listeners = new Set<() => void>();
let hidden: ReadonlyMap<string, Mark> = new Map();

const readMarks = new WeakSet<Mark>();
observeLocalReads(key => {
  const mark = hidden.get(key);
  if (mark) readMarks.add(mark);
});

function publish(next: ReadonlyMap<string, Mark>) {
  hidden = next;
  for (const notify of listeners) notify();
}

subscribeDataOwnerGeneration(() => {
  active.clear();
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
  items: UnreadItems, source: string, stamp: UnreadSnapshot, evidence?: ReadEvidence,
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
    active.set(token, { items, evidence });
    if (!evidence || !hidden.size) return;
    for (const [key, position] of evidence.positions) {
      const mark = hidden.get(key);
      if (mark && mark.version === items.get(key)) mark.position ??= position;
    }
    if (!evidence.watermarks.size) return;
    for (const mark of hidden.values()) {
      if (!mark.position || readMarks.has(mark)) continue;
      const { scope, through } = mark.position;
      const read = evidence.watermarks.get(scope);
      if (read !== undefined && read >= through) readMarks.add(mark);
    }
  }, [items, owner, source, stamp, evidence]);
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
  const events = new Map<string, { position?: Mark['position']; version: string | null }>();
  for (const { evidence, items } of active.values()) {
    for (const [key, version] of items) {
      const prior = events.get(key);
      if (prior) {
        prior.position ??= evidence?.positions.get(key);
        if (prior.version !== version) prior.version = null;
      } else {
        events.set(key, { position: evidence?.positions.get(key), version });
      }
    }
  }
  let skipped = 0;
  let cleared = 0;
  for (const [key, { position, version }] of events) {
    if (!version) {
      skipped++;
    } else if (next.get(key)?.version !== version) {
      next.set(key, { version, batch, position });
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
        if (mark.batch === batch && !readMarks.has(mark)) remaining.delete(key);
      }
      if (remaining.size !== hidden.size) publish(remaining);
    },
  };
}
