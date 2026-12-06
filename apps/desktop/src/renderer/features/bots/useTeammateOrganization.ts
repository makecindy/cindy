import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { useCompanionCloud } from './companionCloudStore';
import { emptyTeammateOrganization, migrateTeammateOrganizationKeys, parseTeammateOrganization, reduceTeammateOrganization,
  teammateCloudOrganizationAliases, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Map<string, Set<() => void>>();

function readOrganization(ownerId: string): string | null {
  return localStorage.getItem(sidebarOwnerStorageKey(key, ownerId));
}

export function updateTeammateOrganization(
  owner: DataOwnerGeneration,
  action: TeammateOrganizationAction | null,
  aliases: ReadonlyMap<string, string> = new Map(),
): boolean {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
  let previous;
  try { previous = parseTeammateOrganization(readOrganization(owner.dataOwnerId)); }
  catch { return false; }
  if (!previous) return false;
  const migrated = migrateTeammateOrganizationKeys(previous, aliases);
  const mapped = action && 'key' in action ? { ...action, key: aliases.get(action.key) ?? action.key } : action;
  const next = mapped ? reduceTeammateOrganization(migrated, mapped) : migrated;
  if (mapped && next === migrated) return false;
  if (next === previous || !writeSidebarOwnerStorage(key, owner.dataOwnerId, JSON.stringify(next))) return false;
  for (const listener of listeners.get(owner.dataOwnerId) ?? []) listener();
  return true;
}

export function useTeammateOrganization(ownerId: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const verifiedCloud = useCompanionCloud(true);
  const aliases = useMemo(() => teammateCloudOrganizationAliases(verifiedCloud), [verifiedCloud]);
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
  const saved = useMemo(() => parseTeammateOrganization(raw) ?? emptyTeammateOrganization, [raw]);
  const organization = useMemo(() => migrateTeammateOrganizationKeys(saved, aliases), [saved, aliases]);
  useEffect(() => {
    if (owner.dataOwnerId === ownerId && organization !== saved) updateTeammateOrganization(owner, null, aliases);
  }, [owner, ownerId, organization, saved, aliases]);
  const update = useCallback((action: TeammateOrganizationAction, expectedOwner = owner) => {
    return expectedOwner.dataOwnerId === ownerId && updateTeammateOrganization(expectedOwner, action, aliases);
  }, [owner, ownerId, aliases]);
  return { organization, update, organizationCloud: verifiedCloud, resolveBuddyKey: (key: string) => aliases.get(key) ?? key };
}
