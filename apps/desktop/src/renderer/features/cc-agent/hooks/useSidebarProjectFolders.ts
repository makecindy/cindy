import { useCallback, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';
import {
  changeProjectFolders,
  readProjectFolders,
  type SidebarProjectFolder,
  type SidebarProjectFolderChange,
} from '../lib/sidebarProjectFolders';

const KEY = 'cc-agent.sidebar.projectFolders.v1';
const log = createLogger('SidebarProjectFolders');
const EMPTY: readonly SidebarProjectFolder[] = [];

const subscribers = new Set<() => void>();
let cached: { owner: ReturnType<typeof getDataOwnerGeneration>; folders: readonly SidebarProjectFolder[] } | undefined;

function notify(): void {
  for (const subscriber of subscribers) subscriber();
}

function onStorage(event: StorageEvent): void {
  const { dataOwnerId } = getDataOwnerGeneration();
  if (dataOwnerId && (event.key === null || event.key === sidebarOwnerStorageKey(KEY, dataOwnerId))) {
    cached = undefined;
    notify();
  }
}

function subscribe(subscriber: () => void): () => void {
  subscribers.add(subscriber);
  if (subscribers.size === 1) window.addEventListener('storage', onStorage);
  const unsubscribeOwner = subscribeDataOwnerGeneration(subscriber);
  return () => {
    unsubscribeOwner();
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      window.removeEventListener('storage', onStorage);
      cached = undefined;
    }
  };
}

function snapshot(): readonly SidebarProjectFolder[] {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId) return EMPTY;
  if (cached?.owner !== owner) {
    cached = { owner, folders: readProjectFolders(readSidebarOwnerStorage(KEY, owner.dataOwnerId)) };
  }
  return cached.folders;
}

export function useSidebarProjectFolders() {
  const folders = useSyncExternalStore(subscribe, snapshot, () => EMPTY);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const change = useCallback((action: SidebarProjectFolderChange): boolean => {
    if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
    const current = readProjectFolders(readSidebarOwnerStorage(KEY, owner.dataOwnerId));
    const next = changeProjectFolders(current, action);
    if (next !== current && !writeSidebarOwnerStorage(KEY, owner.dataOwnerId, JSON.stringify(next))) {
      log.warn('failed to save project folders');
      return false;
    }
    if (next !== current) {
      cached = { owner, folders: next };
      notify();
    }
    return true;
  }, [owner]);
  return { folders, change, owner };
}
