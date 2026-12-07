import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { useCompanionCloud } from './companionCloudStore';
import { taskBotKey } from './remoteBotRoster';
import { emptyTeammateOrganization, LEGACY_CINDY_ORGANIZATION_KEY, migrateTeammateOrganizationKeys,
  parseTeammateOrganization, reduceTeammateOrganization, teammateCloudOrganizationAliases,
  type TeammateOrganization, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Map<string, Set<() => void>>();

function readOrganization(ownerId: string): string | null {
  return localStorage.getItem(sidebarOwnerStorageKey(key, ownerId));
}

function aliasesForOrganization(
  state: TeammateOrganization, aliases: ReadonlyMap<string, string>, singleton?: string, allowDeviceKey = false,
): ReadonlyMap<string, string> {
  if (!singleton || state.singletonCindyDeviceKey !== singleton) return aliases;
  const target = aliases.get(singleton) ?? (allowDeviceKey ? singleton : undefined);
  return target ? new Map([...aliases, [LEGACY_CINDY_ORGANIZATION_KEY, target]]) : aliases;
}

function hasLegacyCindyOrganization(state: TeammateOrganization): boolean {
  const key = LEGACY_CINDY_ORGANIZATION_KEY;
  return Object.hasOwn(state.membership, key) || Object.hasOwn(state.folderEdits ?? {}, key) ||
    state.pins.includes(key) || state.legacyUnpinned.includes(key);
}

export function updateTeammateOrganization(
  owner: DataOwnerGeneration,
  action: TeammateOrganizationAction | null,
  aliases: ReadonlyMap<string, string> = new Map(),
  rememberAliases = false,
  singletonCindyDeviceKey?: string,
): boolean {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) return false;
  let previous;
  try { previous = parseTeammateOrganization(readOrganization(owner.dataOwnerId)); }
  catch { return false; }
  if (!previous) return false;
  const editsDeviceKey = Boolean(action && 'key' in action && action.key !== LEGACY_CINDY_ORGANIZATION_KEY &&
    (action.type !== 'reorder' || action.adjacent !== LEGACY_CINDY_ORGANIZATION_KEY));
  const migrationAliases = aliasesForOrganization(previous, aliases, singletonCindyDeviceKey, editsDeviceKey);
  const migrated = migrateTeammateOrganizationKeys(previous, migrationAliases);
  const resolve = (key: string) => migrationAliases.get(key) ?? key;
  const mapped = action?.type === 'reorder' ? {
    ...action, key: resolve(action.key), adjacent: resolve(action.adjacent), legacy: action.legacy.map(resolve),
    visiblePins: action.visiblePins?.map(resolve),
  }
    : action?.type === 'pin' ? { ...action, key: resolve(action.key), legacy: action.legacy.map(resolve) }
      : action?.type === 'move-buddy' ? { ...action, key: resolve(action.key) } : action;
  let next = mapped ? reduceTeammateOrganization(migrated, mapped) : migrated;
  if (mapped && next === migrated) return false;
  if (mapped && 'key' in mapped && (mapped.key === LEGACY_CINDY_ORGANIZATION_KEY ||
      (mapped.type === 'reorder' && mapped.adjacent === LEGACY_CINDY_ORGANIZATION_KEY))) {
    const previousSource = migrated.singletonCindyDeviceKey;
    // An old aggregate with unknown or different provenance cannot be claimed by a later edit.
    if (!hasLegacyCindyOrganization(migrated) || previousSource !== singletonCindyDeviceKey) {
      next = { ...next, singletonCindyDeviceKey: hasLegacyCindyOrganization(migrated) ? undefined : singletonCindyDeviceKey };
    }
  }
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

export function useTeammateOrganization(ownerId: string | null, singletonCindyDeviceKey?: string) {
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
  const migrationAliases = useMemo(() => aliasesForOrganization(saved, aliases, singletonCindyDeviceKey), [saved, aliases, singletonCindyDeviceKey]);
  const migrated = useMemo(() => migrateTeammateOrganizationKeys(saved, migrationAliases), [saved, migrationAliases]);
  const displayAliases = useMemo(() => aliasesForOrganization(saved, aliases, singletonCindyDeviceKey, true), [saved, aliases, singletonCindyDeviceKey]);
  const organization = useMemo(() => migrateTeammateOrganizationKeys(saved, displayAliases), [saved, displayAliases]);
  useEffect(() => {
    if (raw !== null && owner.dataOwnerId === ownerId && hasLiveIdentity &&
        (migrated !== saved || !sameVerifiedAliases(saved.verifiedAliases, aliases))) {
      updateTeammateOrganization(owner, null, aliases, true, singletonCindyDeviceKey);
    }
  }, [raw, owner, ownerId, migrated, saved, aliases, hasLiveIdentity, singletonCindyDeviceKey]);
  const update = useCallback((action: TeammateOrganizationAction, expectedOwner = owner) => {
    return expectedOwner.dataOwnerId === ownerId && updateTeammateOrganization(expectedOwner, action, aliases, hasLiveIdentity, singletonCindyDeviceKey);
  }, [owner, ownerId, aliases, hasLiveIdentity, singletonCindyDeviceKey]);
  const resolveBuddyKey = useCallback((key: string) => {
    const resolved = displayAliases.get(key) ?? key;
    return hasLiveIdentity ? resolved : saved.verifiedAliases?.[resolved] ?? resolved;
  }, [displayAliases, hasLiveIdentity, saved.verifiedAliases]);
  const buddyOrganizationKey = useCallback((bot: Parameters<typeof taskBotKey>[0]) =>
    resolveBuddyKey(taskBotKey(bot)), [resolveBuddyKey]);
  return { organization, update, buddyOrganizationKey, resolveBuddyKey };
}
