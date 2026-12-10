import { useSyncExternalStore } from 'react';

let states: Record<string, string> = {};
const listeners = new Set<() => void>();
let initialized = false;

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  const api = window.electronAPI?.ghosts;
  if (!api?.onRuntimeChanged) return;
  api.onRuntimeChanged(({ states: next }) => {
    states = next;
    listeners.forEach((l) => l());
  });
  void api
    .runtimeStates()
    .then(({ states: next }) => {
      states = next;
      listeners.forEach((l) => l());
    })
    .catch(() => {
    });
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGhostRuntimeState(id: string): string {
  return useSyncExternalStore(subscribe, () => states[id] ?? 'off');
}

export function __resetGhostRuntimeStatesForTest(): void {
  states = {};
  listeners.clear();
  initialized = false;
}
