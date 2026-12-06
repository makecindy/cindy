import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { useCompanionCloud } from './companionCloudStore';
import { EMPTY_COMPANION_CLOUD_SNAPSHOT } from '../../../shared/companionCloud';
import { taskBotKey } from './remoteBotRoster';
import { emptyTeammateOrganization, migrateTeammateOrganizationKeys, parseTeammateOrganization, reduceTeammateOrganization,
  teammateCloudOrganizationAliases, teammateOrganizationKey, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Map<string, Set<() => void>>();

function readOrganization(ownerId: string): string | null {
  return localStorage.getItem(sidebarOwnerStorageKey(key, ownerId));
}

export function updateTeammateOrganization(
  owner: DataOwnerGeneration,
  action: TeammateOrganizationAction | null,
  aliases: ReadonlyMap<string, string> = new Map(),
  rememberAliases = false,
): boolean {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
  let previous;
  try { previous = parseTeammateOrganization(readOrganization(owner.dataOwnerId)); }
  catch { return false; }
  if (!previous) return false;
  const migrated = migrateTeammateOrganizationKeys(previous, aliases);
  const resolve = (key: string) => aliases.get(key) ?? key;
  const mapped = action?.type === 'reorder' ? { ...action, key: resolve(action.key), adjacent: resolve(action.adjacent), legacy: action.legacy.map(resolve) }
    : action?.type === 'pin' ? { ...action, key: resolve(action.key), legacy: action.legacy.map(resolve) }
      : action?.type === 'move-buddy' ? { ...action, key: resolve(action.key) } : action;
  let next = mapped ? reduceTeammateOrganization(migrated, mapped) : migrated;
  if (mapped && next === migrated) return false;
  if (rememberAliases && !sameVerifiedAliases(previous.verifiedAliases, aliases)) {
    next = { ...next, verifiedAliases: Object.fromEntries(aliases) };
  }
  if (next === previous || !writeSidebarOwnerStorage(key, owner.dataOwnerId, JSON.stringify(next))) return false;
  for (const listener of listeners.get(owner.dataOwnerId) ?? []) listener();
  return true;
}

function sameVerifiedAliases(saved: Record<string, string> | undefined, live: ReadonlyMap<string, string>): boolean {
  return Object.keys(saved ?? {}).length === live.size && [...live].every(([source, target]) => saved?.[source] === target);
}

export function useTeammateOrganization(ownerId: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const verifiedCloud = useCompanionCloud(true);
  const hasLiveIdentity = verifiedCloud.enabled || Boolean(verifiedCloud.humanActorId);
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
    if (raw !== null && owner.dataOwnerId === ownerId && hasLiveIdentity &&
        (organization !== saved || !sameVerifiedAliases(saved.verifiedAliases, aliases))) {
      updateTeammateOrganization(owner, null, aliases, true);
    }
  }, [raw, owner, ownerId, organization, saved, aliases, hasLiveIdentity]);
  const update = useCallback((action: TeammateOrganizationAction, expectedOwner = owner) => {
    return expectedOwner.dataOwnerId === ownerId && updateTeammateOrganization(expectedOwner, action, aliases, hasLiveIdentity);
  }, [owner, ownerId, aliases, hasLiveIdentity]);
  const resolveBuddyKey = useCallback((key: string) => {
    return (hasLiveIdentity ? aliases.get(key) : saved.verifiedAliases?.[key]) ?? key;
  }, [aliases, hasLiveIdentity, saved.verifiedAliases]);
  const buddyOrganizationKey = useCallback((bot: Parameters<typeof teammateOrganizationKey>[0]) => {
    const deviceKey = taskBotKey(bot);
    const resolved = resolveBuddyKey(deviceKey);
    return resolved === deviceKey ? teammateOrganizationKey(bot, EMPTY_COMPANION_CLOUD_SNAPSHOT) : resolved;
  }, [resolveBuddyKey]);
  return { organization, update, buddyOrganizationKey, resolveBuddyKey };
}
