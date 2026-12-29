import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type UnreadSnapshot = { owner: string };
const origins = new WeakMap<object, UnreadSnapshot>();

export function ownerKey(owner: DataOwnerGeneration = getDataOwnerGeneration()) {
  return JSON.stringify([owner.dataOwnerId, owner.generation]);
}

export function unreadSnapshot(value: object, owner?: DataOwnerGeneration): UnreadSnapshot {
  const known = origins.get(value);
  if (known) return known;
  const stamp = { owner: ownerKey(owner) };
  origins.set(value, stamp);
  return stamp;
}

export const runKey = (run: string) => JSON.stringify(['run', 'local', run]);

export function completionKey(id: string, event?: string) {
  return event?.startsWith('run:') ? runKey(event.slice(4)) : JSON.stringify(['done', id, event]);
}

const readListeners = new Set<(key: string) => void>();

export function observeLocalReads(onRead: (key: string) => void) {
  readListeners.add(onRead);
  return () => { readListeners.delete(onRead); };
}

export function confirmLocalRead(key: string) {
  for (const listener of readListeners) listener(key);
}
