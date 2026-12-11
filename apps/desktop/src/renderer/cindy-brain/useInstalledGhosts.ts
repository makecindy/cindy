import { useSyncExternalStore } from 'react';

import type { InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';

let cachedGhosts: InstalledGhost[] | null = null;
const storeListeners = new Set<() => void>();
let changedSubscribed = false;
let unsubscribeChanged: (() => void) | null = null;

function ensureLoaded(): InstalledGhost[] {
  if (cachedGhosts === null) {
    try {
      cachedGhosts = window.electronAPI.ghosts.listSync().ghosts;
    } catch {
      cachedGhosts = [];
    }
  }
  if (!changedSubscribed) {
    changedSubscribed = true;
    try {
      unsubscribeChanged = window.electronAPI.ghosts.onChanged(({ ghosts: next }) => {
        cachedGhosts = next;
        storeListeners.forEach((cb) => cb());
      });
    } catch {
    }
  }
  return cachedGhosts;
}

function getInstalledGhostsSnapshot(): InstalledGhost[] {
  return ensureLoaded();
}

function subscribeInstalledGhosts(cb: () => void): () => void {
  ensureLoaded();
  storeListeners.add(cb);
  return () => {
    storeListeners.delete(cb);
  };
}

function resetInstalledGhostsStore(): void {
  try {
    unsubscribeChanged?.();
  } catch {
  }
  unsubscribeChanged = null;
  cachedGhosts = null;
  changedSubscribed = false;
  storeListeners.clear();
}

export function __resetInstalledGhostsStoreForTest(): void {
  resetInstalledGhostsStore();
}

const EMPTY_GHOSTS: InstalledGhost[] = [];
const emptySnapshot = () => EMPTY_GHOSTS;
const noSubscription = () => () => {};

export function useInstalledGhosts(enabled = true): InstalledGhost[] {
  return useSyncExternalStore(
    enabled ? subscribeInstalledGhosts : noSubscription,
    enabled ? getInstalledGhostsSnapshot : emptySnapshot,
  );
}

export function readInstalledGhostsSnapshot(): InstalledGhost[] {
  return ensureLoaded();
}

let indexedRoster: InstalledGhost[] | undefined;
let rosterByInstance = new Map<string, InstalledGhost>();

export function useInstalledGhostByInstance(instanceId?: string): InstalledGhost | undefined {
  return useSyncExternalStore(instanceId ? subscribeInstalledGhosts : noSubscription, () => {
    if (!instanceId) return;
    const roster = getInstalledGhostsSnapshot();
    if (roster !== indexedRoster) {
      indexedRoster = roster;
      rosterByInstance = new Map(roster.map(ghost => [installedGhostStoragePart(ghost), ghost]));
    }
    return rosterByInstance.get(instanceId);
  }, () => undefined);
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(resetInstalledGhostsStore);
}
