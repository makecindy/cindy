import { useEffect, useSyncExternalStore } from 'react';

import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget';

const listeners = new Set<() => void>();
let current: number | null = null;
let loaded = false;
let loading: Promise<void> | null = null;

function botsApi() {
  return window.electronAPI?.localDb?.bots ?? null;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeBuddyContextWindowDefault(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBuddyContextWindowDefault(): number | null {
  return current;
}

export function loadBuddyContextWindowDefault(): Promise<void> {
  if (loaded) return Promise.resolve();
  const api = botsApi();
  if (!api || typeof api.getContextWindowDefault !== 'function') return Promise.resolve();
  loading ??= api
    .getContextWindowDefault()
    .then((state) => {
      current = normalizeContextWindowBudget(state?.contextWindowBudget);
      loaded = true;
    })
    .catch(() => {
    })
    .finally(() => {
      loading = null;
      emit();
    });
  return loading;
}

export async function setBuddyContextWindowDefault(next: number | null): Promise<void> {
  const api = botsApi();
  if (!api || typeof api.setContextWindowDefault !== 'function') {
    throw new Error('Buddy context window default is not ready');
  }
  const state = await api.setContextWindowDefault({ contextWindowBudget: next });
  current = normalizeContextWindowBudget(state?.contextWindowBudget);
  loaded = true;
  emit();
}

export function useBuddyContextWindowDefault(): number | null {
  const value = useSyncExternalStore(
    subscribeBuddyContextWindowDefault,
    getBuddyContextWindowDefault,
    getBuddyContextWindowDefault,
  );
  useEffect(() => {
    void loadBuddyContextWindowDefault();
  }, []);
  return value;
}
