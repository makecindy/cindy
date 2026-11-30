import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { emptyTeammateOrganization, parseTeammateOrganization, reduceTeammateOrganization, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Set<() => void>();

export function updateTeammateOrganization(owner: DataOwnerGeneration, action: TeammateOrganizationAction): boolean {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
  const previous = parseTeammateOrganization(readSidebarOwnerStorage(key, owner.dataOwnerId));
  if (!previous) return false;
  const next = reduceTeammateOrganization(previous, action);
  if (next === previous || !writeSidebarOwnerStorage(key, owner.dataOwnerId, JSON.stringify(next))) return false;
  for (const listener of listeners) listener();
  return true;
}

export function useTeammateOrganization(ownerId: string | null) {
  const { subscribe, getSnapshot } = useMemo(() => {
    let cached: string | null | undefined;
    const getSnapshot = () => {
      if (cached === undefined) cached = readSidebarOwnerStorage(key, ownerId);
      return cached;
    };
    const subscribe = (listener: () => void) => {
      if (!ownerId) return () => {};
      const ownerKey = sidebarOwnerStorageKey(key, ownerId);
      const refresh = () => { cached = undefined; listener(); };
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === ownerKey) refresh();
      };
      listeners.add(refresh);
      const unsubscribe = subscribeDataOwnerGeneration(refresh);
      window.addEventListener('storage', onStorage);
      return () => {
        listeners.delete(refresh);
        unsubscribe();
        window.removeEventListener('storage', onStorage);
        cached = undefined;
      };
    };
    return { subscribe, getSnapshot };
  }, [ownerId]);
  const raw = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const organization = useMemo(() => parseTeammateOrganization(raw) ?? emptyTeammateOrganization, [raw]);
  const update = useCallback((action: TeammateOrganizationAction) => {
    const owner = getDataOwnerGeneration();
    return owner.dataOwnerId === ownerId && updateTeammateOrganization(owner, action);
  }, [ownerId]);
  return { organization, update };
}
