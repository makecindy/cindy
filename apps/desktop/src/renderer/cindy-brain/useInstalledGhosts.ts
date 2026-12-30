import { useSyncExternalStore } from 'react';
import { isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import type { DesktopInstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';

let cachedGhosts: DesktopInstalledGhost[] | null = null;
const storeListeners = new Set<() => void>();
let changedSubscribed = false;
let unsubscribeOwner: (() => void) | null = null;
let unsubscribeChanged: (() => void) | null = null;

function ensureLoaded(): DesktopInstalledGhost[] {
  if (cachedGhosts === null) {
    try {
      cachedGhosts = window.electronAPI.ghosts.listSync().ghosts;
    } catch {
      cachedGhosts = [];
    }
  }
  if (!changedSubscribed) {
    changedSubscribed = true;
    unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      cachedGhosts = null;
      storeListeners.forEach((cb) => cb());
    });
    try {
      unsubscribeChanged = window.electronAPI.ghosts.onChanged(({ ghosts: next }, ownerStamp?: unknown) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        cachedGhosts = next;
        storeListeners.forEach((cb) => cb());
      });
    } catch {
    }
  }
  return cachedGhosts;
}

function getInstalledGhostsSnapshot(): DesktopInstalledGhost[] {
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
  unsubscribeOwner?.();
  unsubscribeOwner = null;
  unsubscribeChanged = null;
  cachedGhosts = null;
  changedSubscribed = false;
  storeListeners.clear();
}

export function __resetInstalledGhostsStoreForTest(): void {
  resetInstalledGhostsStore();
}

const EMPTY_GHOSTS: DesktopInstalledGhost[] = [];
const emptySnapshot = () => EMPTY_GHOSTS;
const noSubscription = () => () => {};

export function useInstalledGhosts(enabled = true): DesktopInstalledGhost[] {
  return useSyncExternalStore(
    enabled ? subscribeInstalledGhosts : noSubscription,
    enabled ? getInstalledGhostsSnapshot : emptySnapshot,
  );
}

export function readInstalledGhostsSnapshot(): DesktopInstalledGhost[] {
  return ensureLoaded();
}

let indexedRoster: DesktopInstalledGhost[] | undefined;
let rosterByInstance = new Map<string, DesktopInstalledGhost>();

export function useInstalledGhostByInstance(instanceId?: string): DesktopInstalledGhost | undefined {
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
