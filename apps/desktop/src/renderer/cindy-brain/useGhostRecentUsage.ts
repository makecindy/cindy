import { useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '../contexts/dataOwnerGeneration';

let cachedRecentIds: string[] | null = null;
let cachedOwner: DataOwnerGeneration | null = null;
const storeListeners = new Set<() => void>();
let changedSubscribed = false;
let unsubscribeChanged: (() => void) | null = null;
let unsubscribeOwner: (() => void) | null = null;

function isSameOwner(left: DataOwnerGeneration | null, right: DataOwnerGeneration): boolean {
  return left !== null && left.dataOwnerId === right.dataOwnerId && left.generation === right.generation;
}

function ensureLoaded(): string[] {
  const owner = getDataOwnerGeneration();
  if (cachedRecentIds === null || !isSameOwner(cachedOwner, owner)) {
    cachedOwner = owner;
    try {
      const ids = window.electronAPI?.ghosts?.recentUsageSync?.()?.ids;
      cachedRecentIds = Array.isArray(ids) ? ids : [];
    } catch {
      cachedRecentIds = [];
    }
  }
  if (!changedSubscribed) {
    changedSubscribed = true;
    unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      cachedRecentIds = null;
      cachedOwner = null;
      storeListeners.forEach((cb) => cb());
    });
    try {
      unsubscribeChanged = window.electronAPI?.ghosts?.onRecentUsageChanged?.(({ ids }) => {
        cachedOwner = getDataOwnerGeneration();
        cachedRecentIds = Array.isArray(ids) ? ids : [];
        storeListeners.forEach((cb) => cb());
      }) ?? null;
    } catch {
    }
  }
  return cachedRecentIds;
}

function getRecentUsageSnapshot(): string[] {
  return ensureLoaded();
}

function subscribeRecentUsage(cb: () => void): () => void {
  ensureLoaded();
  storeListeners.add(cb);
  return () => {
    storeListeners.delete(cb);
  };
}

function resetRecentUsageStore(): void {
  try {
    unsubscribeChanged?.();
  } catch {
  }
  unsubscribeChanged = null;
  unsubscribeOwner?.();
  unsubscribeOwner = null;
  cachedRecentIds = null;
  cachedOwner = null;
  changedSubscribed = false;
  storeListeners.clear();
}

export function __resetGhostRecentUsageStoreForTest(): void {
  resetRecentUsageStore();
}

const EMPTY_IDS: string[] = [];
const emptySnapshot = () => EMPTY_IDS;
const noSubscription = () => () => {};

export function useGhostRecentUsageIds(enabled = true): string[] {
  return useSyncExternalStore(
    enabled ? subscribeRecentUsage : noSubscription,
    enabled ? getRecentUsageSnapshot : emptySnapshot,
  );
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(resetRecentUsageStore);
}
