import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { parseUpdateQueue, type UpdateQueueState } from './updateQueueState';

const STORAGE_KEY_PREFIX = 'cindy.deviceUpdateQueue';

interface CachedQueue {
  ownerId: string;
  raw: string | null;
  state: UpdateQueueState | null;
}

let cached: CachedQueue | null = null;
let unsaved: { ownerId: string; state: UpdateQueueState | null } | null = null;
const listeners = new Set<() => void>();
const storageKey = (ownerId: string) => `${STORAGE_KEY_PREFIX}.${encodeURIComponent(ownerId)}`;

function notify(): void {
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(notify);
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key.startsWith(STORAGE_KEY_PREFIX)) notify();
  });
}

export function readUpdateQueue(): UpdateQueueState | null {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  if (!ownerId) return null;
  if (unsaved?.ownerId === ownerId) return unsaved.state;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey(ownerId));
  } catch {
    return null;
  }
  if (cached?.ownerId !== ownerId || cached.raw !== raw) cached = { ownerId, raw, state: parseUpdateQueue(raw) };
  return cached.state;
}

export function changeUpdateQueue(update: (state: UpdateQueueState | null) => UpdateQueueState | null): void {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  if (!ownerId) return;
  const current = readUpdateQueue();
  const state = update(current);
  if (state === current) return;
  const raw = state ? JSON.stringify(state) : null;
  try {
    if (raw === null) window.localStorage.removeItem(storageKey(ownerId));
    else window.localStorage.setItem(storageKey(ownerId), raw);
    unsaved = null;
    cached = { ownerId, raw, state };
  } catch {
    unsaved = { ownerId, state };
  }
  notify();
}

export function subscribeUpdateQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUpdateQueue(): UpdateQueueState | null {
  return useSyncExternalStore(subscribeUpdateQueue, readUpdateQueue);
}
