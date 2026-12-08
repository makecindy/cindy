import { useSyncExternalStore } from 'react';

type MakerApi = NonNullable<NonNullable<Window['electronAPI']>['maker']>;
type FlipPayload = { sessionId: string; active: boolean };

interface SessionIdSetSource {
  onChanged: (api: MakerApi) => ((cb: (payload: FlipPayload) => void) => unknown) | undefined;
  list: (api: MakerApi) => (() => Promise<{ sessionIds: string[] }>) | undefined;
}

function createSessionIdSetStore(source: SessionIdSetSource) {
  const listeners = new Set<() => void>();
  const activeIds = new Set<string>();
  let snapshot: ReadonlySet<string> = new Set();
  let initialized = false;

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
    if (initialized || typeof window === 'undefined') return;
    const api = window.electronAPI?.maker;
    const onChanged = api ? source.onChanged(api) : undefined;
    if (!api || !onChanged) return;
    initialized = true;
    onChanged((payload) => {
      applyChange(payload.sessionId, payload.active);
    });
    void source
      .list(api)?.()
      .then(({ sessionIds }) => {
        let changed = false;
        for (const id of sessionIds) {
          if (!activeIds.has(id)) {
            activeIds.add(id);
            changed = true;
          }
        }
        if (changed) emit();
      })
      .catch(() => {
      });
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
      initialized = false;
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
