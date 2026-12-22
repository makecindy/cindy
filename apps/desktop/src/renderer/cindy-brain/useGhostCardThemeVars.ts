import { useSyncExternalStore } from 'react';

import { buildGhostThemeVarsBlock, observeHostTheme } from './ghostPanelTheme';

export interface GhostCardThemeVarsStore {
  subscribe(cb: () => void): () => void;
  getSnapshot(): string;
}

export function createGhostCardThemeVarsStore(
  buildVars: () => string = buildGhostThemeVarsBlock,
  observe: (onChange: () => void) => () => void = observeHostTheme,
): GhostCardThemeVarsStore {
  let cachedVars: string | null = null;
  const subscribers = new Set<() => void>();
  let stopObserving: (() => void) | null = null;

  const recompute = (): void => {
    const next = buildVars();
    if (next === cachedVars) return;
    cachedVars = next;
    for (const cb of subscribers) cb();
  };

  return {
    subscribe(cb) {
      subscribers.add(cb);
      if (!stopObserving) {
        stopObserving = observe(recompute);
        recompute();
      }
      return () => {
        subscribers.delete(cb);
        if (subscribers.size === 0 && stopObserving) {
          stopObserving();
          stopObserving = null;
        }
      };
    },
    getSnapshot() {
      if (cachedVars === null) cachedVars = buildVars();
      return cachedVars;
    },
  };
}

const sharedStore = createGhostCardThemeVarsStore();

export function useGhostCardThemeVars(): string {
  return useSyncExternalStore(sharedStore.subscribe, sharedStore.getSnapshot);
}
