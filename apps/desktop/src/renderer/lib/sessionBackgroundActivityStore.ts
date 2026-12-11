import { useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '../contexts/dataOwnerGeneration';

type MakerApi = NonNullable<NonNullable<Window['electronAPI']>['maker']>;
type FlipPayload = { sessionId: string; active: boolean };

interface SessionIdSetSource {
  onChanged: (api: MakerApi) => ((cb: (payload: FlipPayload) => void) => () => void) | undefined;
  list: (api: MakerApi) => (() => Promise<{ sessionIds: string[] }>) | undefined;
}

function createSessionIdSetStore(source: SessionIdSetSource) {
  const listeners = new Set<() => void>();
  const activeIds = new Set<string>();
  let snapshot: ReadonlySet<string> = new Set();
  let unsubscribePush: (() => void) | undefined;
  let unsubscribeOwner: (() => void) | undefined;
  let updatedDuringList: Set<string> | undefined;

  function emit(): void {
    snapshot = new Set(activeIds);
    for (const l of listeners) l();
  }

  function applyChange(sessionId: string, active: boolean): void {
    const has = activeIds.has(sessionId);
    if (active === has) return;
    if (active) activeIds.add(sessionId);
    else activeIds.delete(sessionId);
    emit();
  }

  async function initializeList(api: MakerApi): Promise<void> {
    const list = source.list(api);
    if (!list) {
      updatedDuringList = undefined;
      return;
    }
    const updated = new Set<string>();
    updatedDuringList = updated;
    try {
      const { sessionIds } = await list();
      if (updatedDuringList !== updated) return;
      const previousSize = activeIds.size;
      for (const id of sessionIds) {
        if (!updated.has(id)) activeIds.add(id);
      }
      if (activeIds.size !== previousSize) emit();
    } finally {
      if (updatedDuringList === updated) updatedDuringList = undefined;
    }
  }

  function ensureInitialized(): void {
    if (unsubscribeOwner || typeof window === 'undefined') return;
    const api = window.electronAPI?.maker;
    const onChanged = api ? source.onChanged(api) : undefined;
    if (!api || !onChanged) return;
    const refreshList = () => void initializeList(api).catch(() => {});
    unsubscribePush = onChanged((payload) => {
      updatedDuringList?.add(payload.sessionId);
      applyChange(payload.sessionId, payload.active);
    });
    unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      activeIds.clear();
      refreshList();
      emit();
    });
    refreshList();
  }

  return {
    subscribe(listener: () => void): () => void {
      ensureInitialized();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: (): ReadonlySet<string> => snapshot,
    reset(): void {
      activeIds.clear();
      snapshot = new Set();
      listeners.clear();
      updatedDuringList = undefined;
      unsubscribePush?.();
      unsubscribeOwner?.();
      unsubscribePush = undefined;
      unsubscribeOwner = undefined;
    },
  };
}

const modelActivityStore = createSessionIdSetStore({
  onChanged: (api) => api.onSessionBackgroundActivityChanged,
  list: (api) => api.listSessionBackgroundActivity,
});

const commandWorkStore = createSessionIdSetStore({
  onChanged: (api) => api.onSessionBackgroundWorkChanged,
  list: (api) => api.listSessionBackgroundWork,
});

export function useBackgroundActivitySessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    modelActivityStore.subscribe,
    modelActivityStore.getSnapshot,
    modelActivityStore.getSnapshot,
  );
}

export function useBackgroundCommandWorkSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    commandWorkStore.subscribe,
    commandWorkStore.getSnapshot,
    commandWorkStore.getSnapshot,
  );
}

export function resetSessionBackgroundActivityStoreForTests(): void {
  modelActivityStore.reset();
  commandWorkStore.reset();
}
