import { useEffect, useSyncExternalStore } from 'react';
import { isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useAuth } from '@/contexts/AuthContext';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import {
  ignoredUpdateAttentionStorageKey,
  mergeIgnoredPluginUpdateAttentionBatch,
  shouldShowPluginUpdateAttention,
  type PluginUpdateAttentionHold,
} from '../../../../shared/pluginUpdateAttention';

type AuthMode = 'signed-out' | 'local' | 'cloud';

interface AttentionStoreSnapshot {
  ownerKey: string | null;
  holds: readonly PluginUpdateAttentionHold[];
  revision: number;
}

const listeners = new Set<() => void>();
const memoryIgnoredBatchByStorageKey = new Map<string, string>();
let snapshot: AttentionStoreSnapshot = { ownerKey: null, holds: [], revision: 0 };
let activeConsumers = 0;
let activeOwnerKey: string | null = null;
let activeStorageKey: string | null = null;
let unsubscribeIpc: (() => void) | null = null;
let unsubscribeHost: (() => void) | null = null;
let requestSequence = 0;

function attentionOwnerKey(
  mode: AuthMode,
  dataOwnerId: string | null,
  dataOwnerGeneration: number,
): string {
  return JSON.stringify([mode, dataOwnerId ?? null, dataOwnerGeneration]);
}

function emit(next?: Partial<Omit<AttentionStoreSnapshot, 'revision'>>): void {
  snapshot = {
    ownerKey: next && 'ownerKey' in next ? (next.ownerKey ?? null) : snapshot.ownerKey,
    holds: next && 'holds' in next ? (next.holds ?? []) : snapshot.holds,
    revision: snapshot.revision + 1,
  };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AttentionStoreSnapshot {
  return snapshot;
}

function readIgnoredBatchKey(storageKey: string): string | null {
  if (memoryIgnoredBatchByStorageKey.has(storageKey)) {
    const value = memoryIgnoredBatchByStorageKey.get(storageKey);
    return value && value.length > 0 ? value : null;
  }
  try {
    const value = window.localStorage.getItem(storageKey);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function loadForOwner(ownerKey: string): void {
  const listUpdateAttention = window.electronAPI?.pluginMarket?.listUpdateAttention;
  if (!listUpdateAttention) {
    emit({ ownerKey, holds: [] });
    return;
  }
  const current = ++requestSequence;
  void listUpdateAttention().then((next) => {
    if (activeConsumers === 0 || activeOwnerKey !== ownerKey || current !== requestSequence) return;
    emit({ ownerKey, holds: Array.isArray(next) ? next : [] });
  }, () => undefined);
}

function onStorage(event: StorageEvent): void {
  if (event.storageArea !== window.localStorage || (event.key !== null && event.key !== activeStorageKey)) return;
  if (activeStorageKey) memoryIgnoredBatchByStorageKey.delete(activeStorageKey);
  emit();
}

function refreshOnForeground(): void {
  if (document.visibilityState !== 'hidden' && activeConsumers > 0 && activeOwnerKey !== null) {
    loadForOwner(activeOwnerKey);
  }
}

function attachConsumer(ownerKey: string, storageKey: string): () => void {
  if (activeConsumers === 0) {
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refreshOnForeground);
    window.addEventListener('online', refreshOnForeground);
    document.addEventListener('visibilitychange', refreshOnForeground);
    unsubscribeHost = window.electronAPI?.hostConnection?.onStateChanged(state => {
      if (state.status === 'connected' && activeOwnerKey !== null) loadForOwner(activeOwnerKey);
    }) ?? null;
  }
  activeStorageKey = storageKey;
  activeConsumers += 1;
  if (activeOwnerKey !== ownerKey) {
    activeOwnerKey = ownerKey;
    if (snapshot.ownerKey !== ownerKey) {
      snapshot = { ownerKey: null, holds: [], revision: snapshot.revision + 1 };
    }
    loadForOwner(ownerKey);
  }
  if (unsubscribeIpc === null) {
    const subscribeIpc = window.electronAPI?.pluginMarket?.onUpdateConsentHoldsChanged;
    if (subscribeIpc) {
      unsubscribeIpc = subscribeIpc(() => {
        if (activeConsumers > 0 && activeOwnerKey !== null) {
          loadForOwner(activeOwnerKey);
        }
      });
    }
  }
  return () => {
    activeConsumers = Math.max(0, activeConsumers - 1);
    if (activeConsumers === 0) {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refreshOnForeground);
      window.removeEventListener('online', refreshOnForeground);
      document.removeEventListener('visibilitychange', refreshOnForeground);
      activeStorageKey = null;
      requestSequence += 1;
      activeOwnerKey = null;
      unsubscribeIpc?.();
      unsubscribeIpc = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      snapshot = { ownerKey: null, holds: [], revision: snapshot.revision + 1 };
    }
  };
}

export function ignorePluginUpdateAttention(
  mode: AuthMode,
  dataOwnerId: string | null,
  dataOwnerGeneration: number,
  renderedHolds?: readonly PluginUpdateAttentionHold[],
): void {
  const ownerKey = attentionOwnerKey(mode, dataOwnerId, dataOwnerGeneration);
  const storageKey = ignoredUpdateAttentionStorageKey(mode, dataOwnerId);
  const persist = (holds: readonly PluginUpdateAttentionHold[]) => {
    const batchKey = mergeIgnoredPluginUpdateAttentionBatch(
      readIgnoredBatchKey(storageKey),
      holds,
    );
    if (!batchKey) return;
    try {
      window.localStorage.setItem(storageKey, batchKey);
      memoryIgnoredBatchByStorageKey.delete(storageKey);
    } catch {
      memoryIgnoredBatchByStorageKey.set(storageKey, batchKey);
    }
    emit();
  };
  if (renderedHolds) {
    if (!isDataOwnerGenerationCurrent({ dataOwnerId, generation: dataOwnerGeneration })) return;
    if (activeOwnerKey !== null && activeOwnerKey !== ownerKey) return;
    persist(renderedHolds);
    return;
  }
  if (snapshot.ownerKey === ownerKey) {
    persist(snapshot.holds);
    return;
  }
  if (isSidebarWindow()) return;
  const listUpdateAttention = window.electronAPI?.pluginMarket?.listUpdateAttention;
  if (!listUpdateAttention) return;
  void listUpdateAttention().then((holds) => {
    if (!isDataOwnerGenerationCurrent({ dataOwnerId, generation: dataOwnerGeneration })) return;
    if (activeOwnerKey !== null && activeOwnerKey !== ownerKey) return;
    if (Array.isArray(holds)) persist(holds);
  }).catch(() => {
  });
}

export function usePluginUpdateAttention(enabled = true): boolean {
  const auth = useAuth();
  const mode: AuthMode = auth.mode ?? 'local';
  const dataOwnerId = auth.dataOwnerId ?? null;
  const dataOwnerGeneration = auth.dataOwnerGeneration ?? 0;
  const suppressedWindow = isSecondaryWindow() || isSidebarWindow();
  const ownerKey = attentionOwnerKey(mode, dataOwnerId, dataOwnerGeneration);
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled || suppressedWindow) return;
    return attachConsumer(ownerKey, ignoredUpdateAttentionStorageKey(mode, dataOwnerId));
  }, [enabled, ownerKey, mode, dataOwnerId, suppressedWindow]);

  if (!enabled || suppressedWindow) return false;
  const ignoredBatchKey = readIgnoredBatchKey(ignoredUpdateAttentionStorageKey(mode, dataOwnerId));
  return shouldShowPluginUpdateAttention({
    holds: current.holds,
    ignoredBatchKey,
    sameOwner: current.ownerKey === ownerKey,
    secondaryOrSidebarWindow: suppressedWindow,
  });
}

export const __testing = {
  reset(): void {
    requestSequence += 1;
    activeConsumers = 0;
    activeOwnerKey = null;
    activeStorageKey = null;
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', refreshOnForeground);
    window.removeEventListener('online', refreshOnForeground);
    document.removeEventListener('visibilitychange', refreshOnForeground);
    unsubscribeIpc?.();
    unsubscribeIpc = null;
    unsubscribeHost?.();
    unsubscribeHost = null;
    memoryIgnoredBatchByStorageKey.clear();
    snapshot = { ownerKey: null, holds: [], revision: snapshot.revision + 1 };
  },
};
