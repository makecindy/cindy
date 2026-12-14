import { useCallback, useEffect, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { ModelAccessStatus } from '../../shared/modelAccess';

const IDLE: ModelAccessStatus = {
  state: 'idle',
  source: null,
  endpoint: null,
  accountTier: null,
};

interface StatusStore {
  owner: DataOwnerGeneration;
  status: ModelAccessStatus;
  listeners: Set<() => void>;
}

let store: StatusStore | null = null;

function currentStore(): StatusStore {
  const owner = getDataOwnerGeneration();
  if (!store || store.owner !== owner) {
    store = { owner, status: IDLE, listeners: new Set() };
  }
  return store;
}

function publishStatus(target: StatusStore, next: ModelAccessStatus): void {
  if (!isDataOwnerGenerationCurrent(target.owner)) return;
  target.status = next;
  for (const listener of target.listeners) listener();
}

export function useModelAccessStatus(): ModelAccessStatus {
  const activeStore = currentStore();
  const subscribe = useCallback(
    (listener: () => void) => {
      activeStore.listeners.add(listener);
      return () => {
        activeStore.listeners.delete(listener);
      };
    },
    [activeStore],
  );
  const getSnapshot = useCallback(() => activeStore.status, [activeStore]);

  useEffect(() => {
    const api = window.electronAPI?.modelAccess;
    if (!api?.getStatus || !api.onStatusChange) return;

    let cancelled = false;
    void api
      .getStatus()
      .then((s) => {
        if (!cancelled) publishStatus(activeStore, s);
      })
      .catch(() => undefined);
    const unsubscribe = api.onStatusChange((s) => publishStatus(activeStore, s));
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [activeStore]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
