import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { emptyTeammateOrganization, parseTeammateOrganization, reduceTeammateOrganization, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Map<string, Set<() => void>>();

function readOrganization(ownerId: string): string | null {
  return localStorage.getItem(sidebarOwnerStorageKey(key, ownerId));
}

export function updateTeammateOrganization(owner: DataOwnerGeneration, action: TeammateOrganizationAction): boolean {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
  let previous;
  try { previous = parseTeammateOrganization(readOrganization(owner.dataOwnerId)); }
  catch { return false; }
  if (!previous) return false;
  const next = reduceTeammateOrganization(previous, action);
  if (next === previous || !writeSidebarOwnerStorage(key, owner.dataOwnerId, JSON.stringify(next))) return false;
  for (const listener of listeners.get(owner.dataOwnerId) ?? []) listener();
  return true;
}

export function useTeammateOrganization(ownerId: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const { subscribe, getSnapshot } = useMemo(() => {
    let cached: string | null | undefined;
    const getSnapshot = () => {
      if (getDataOwnerGeneration().dataOwnerId !== ownerId) return null;
      if (cached === undefined) {
        try { cached = ownerId ? readOrganization(ownerId) : null; }
        catch { cached = null; }
      }
      return cached;
    };
    const subscribe = (listener: () => void) => {
      if (!ownerId) return () => {};
      const ownerKey = sidebarOwnerStorageKey(key, ownerId);
      const refresh = () => { cached = undefined; listener(); };
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === ownerKey) refresh();
      };
      const ownerListeners = listeners.get(ownerId) ?? new Set<() => void>();
      ownerListeners.add(refresh);
      listeners.set(ownerId, ownerListeners);
      const unsubscribe = subscribeDataOwnerGeneration(refresh);
      window.addEventListener('storage', onStorage);
      return () => {
        ownerListeners.delete(refresh);
        if (!ownerListeners.size) listeners.delete(ownerId);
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
    return owner.dataOwnerId === ownerId && updateTeammateOrganization(owner, action);
  }, [owner, ownerId]);
  return { organization, update };
}
