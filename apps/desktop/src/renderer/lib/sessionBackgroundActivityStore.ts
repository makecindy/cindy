import { useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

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
  let disconnect: (() => void) | undefined;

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

  function ensureInitialized(): void {
    if (disconnect || typeof window === 'undefined') return;
    const api = window.electronAPI?.maker;
    const onChanged = api ? source.onChanged(api) : undefined;
    if (!api || !onChanged) return;
    const list = source.list(api);
    let current = true;
    let pushedIds = list ? new Set<string>() : undefined;
    const unsubscribe = onChanged((payload) => {
      if (!current) return;
      pushedIds?.add(payload.sessionId);
      applyChange(payload.sessionId, payload.active);
    });
    disconnect = () => {
      current = false;
      pushedIds = undefined;
      unsubscribe?.();
    };
    void list?.()
      .then(({ sessionIds }) => {
        if (!current) return;
        const updatedIds = pushedIds;
        pushedIds = undefined;
        let changed = false;
        for (const id of sessionIds) {
          if (!updatedIds?.has(id) && !activeIds.has(id)) {
            activeIds.add(id);
            changed = true;
          }
        }
        if (changed) emit();
      })
      .catch(() => {
        pushedIds = undefined;
      });
  }

  function disconnectSource(): void {
    disconnect?.();
    disconnect = undefined;
  }

  subscribeDataOwnerGeneration(() => {
    disconnectSource();
    if (activeIds.size > 0) {
      activeIds.clear();
      emit();
    }
    if (listeners.size > 0) ensureInitialized();
  });

  return {
    subscribe(listener: () => void): () => void {
      ensureInitialized();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: (): ReadonlySet<string> => snapshot,
    reset(): void {
      disconnectSource();
      activeIds.clear();
      snapshot = new Set();
      listeners.clear();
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
