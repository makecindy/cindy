import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList, useDeviceLinkDeviceListAuthoritative } from '@/features/device-link/useDeviceLinkDeviceList';
import { useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt, localCompanionNeedsRecovery } from './companionCloudPresentation';
import { taskBotKey } from './remoteBotRoster';
import { cloudTeammateOrganizationKey, emptyTeammateOrganization, LEGACY_CINDY_ORGANIZATION_KEY, migrateTeammateOrganizationKeys,
  parseTeammateOrganization, reduceTeammateOrganization, teammateCloudOrganizationAliases, teammatePinnedKeys,
  type TeammateOrganization, type TeammateOrganizationAction } from './teammateOrganization';

const key = 'sidebar.teammateOrganization.v1';
const listeners = new Map<string, Set<() => void>>();
type LocalOnlyKeys = { local: ReadonlyMap<string, string>; remote: ReadonlyMap<string, string> };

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

function retainLocalOnlyAliases(
  saved: TeammateOrganization['verifiedAliases'], live: ReadonlyMap<string, string>, localOnly: LocalOnlyKeys,
): Map<string, string> {
  const retained = new Map(live);
  for (const [localKey, deviceKey] of localOnly.local) {
    const previous = saved?.[localKey];
    if (previous && saved?.[deviceKey] === previous && !live.has(localKey) && !live.has(deviceKey)) {
      retained.set(localKey, previous);
      retained.set(deviceKey, previous);
    }
  }
  for (const [deviceKey, canonical] of localOnly.remote) {
    if (saved?.[deviceKey] === canonical && !retained.has(deviceKey)) retained.set(deviceKey, canonical);
  }
  return retained;
}

export function updateTeammateOrganization(
  owner: DataOwnerGeneration,
  action: TeammateOrganizationAction | null,
  aliases: ReadonlyMap<string, string> = new Map(),
  rememberAliases = false,
  singletonCindyDeviceKey?: string,
  localOnly?: LocalOnlyKeys,
  aggregateCindyMemberKeys?: readonly string[],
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
  let mapped = action?.type === 'reorder' ? {
    ...action, key: resolve(action.key), adjacent: resolve(action.adjacent), legacy: action.legacy.map(resolve),
    visiblePins: action.visiblePins?.map(resolve),
  }
    : action?.type === 'pin' ? { ...action, key: resolve(action.key), legacy: action.legacy.map(resolve) }
      : action?.type === 'move-buddy' ? { ...action, key: resolve(action.key) } : action;
  let base = migrated;
  let mergedReorderedPins: string[] | undefined;
  if ((mapped?.type === 'pin' || mapped?.type === 'move-buddy' || mapped?.type === 'reorder') && mapped.mergedCindyMembers &&
      mapped.key !== LEGACY_CINDY_ORGANIZATION_KEY) {
    if (new Set(mapped.mergedCindyMembers).size < 2 || hasLegacyCindyOrganization(migrated)) return false;
    const source = mapped.key;
    const aggregate = LEGACY_CINDY_ORGANIZATION_KEY;
    const inheritedFolder = migrated.membership[source];
    let pins = migrated.pins.flatMap(key => key === source ? [key, aggregate] : [key]);
    if (mapped.type === 'reorder') {
      const adjacent = mapped.adjacent;
      const ordered = teammatePinnedKeys(migrated, mapped.legacy);
      const from = ordered.indexOf(source);
      const to = ordered.indexOf(adjacent);
      if (from < 0 || to < 0 || from === to) return false;
      pins = ordered.map(key => key === source ? aggregate : key);
      mergedReorderedPins = ordered.flatMap(key => {
        if (key === source && !migrated.pins.includes(source)) return [];
        if (key !== adjacent) return [key];
        return to < from ? [aggregate, key] : [key, aggregate];
      });
    }
    base = {
      ...migrated,
      membership: inheritedFolder ? { ...migrated.membership, [aggregate]: inheritedFolder } : migrated.membership,
      pins,
      legacyUnpinned: migrated.legacyUnpinned.includes(source) ? [...migrated.legacyUnpinned, aggregate] : migrated.legacyUnpinned,
      aggregateCindyMemberKeys: [...new Set(mapped.mergedCindyMembers)].sort(),
      singletonCindyDeviceKey: undefined,
    };
    const aggregateKey = (key: string) => key === source ? aggregate : key;
    mapped = mapped.type === 'reorder'
      ? { ...mapped, key: aggregate, legacy: mapped.legacy.map(aggregateKey), visiblePins: mapped.visiblePins?.map(aggregateKey) }
      : mapped.type === 'pin' ? { ...mapped, key: aggregate, legacy: mapped.legacy.map(aggregateKey) }
        : { ...mapped, key: aggregate };
  }
  let next = mapped ? reduceTeammateOrganization(base, mapped) : base;
  if (mapped && next === base) return false;
  if (mergedReorderedPins) next = { ...next, pins: mergedReorderedPins };
  if (base === migrated && mapped && 'key' in mapped && (mapped.key === LEGACY_CINDY_ORGANIZATION_KEY ||
      (mapped.type === 'reorder' && mapped.adjacent === LEGACY_CINDY_ORGANIZATION_KEY))) {
    const previousSource = migrated.singletonCindyDeviceKey;
    if (!hasLegacyCindyOrganization(migrated) || previousSource !== singletonCindyDeviceKey) {
      next = { ...next, singletonCindyDeviceKey: hasLegacyCindyOrganization(migrated) ? undefined : singletonCindyDeviceKey };
    }
  }
  if (aggregateCindyMemberKeys && aggregateCindyMemberKeys.length > 1 && !next.aggregateCindyMemberKeys &&
      !next.singletonCindyDeviceKey && hasLegacyCindyOrganization(next)) {
    next = { ...next, aggregateCindyMemberKeys: [...aggregateCindyMemberKeys] };
  }
  if (rememberAliases) {
    const remembered = localOnly ? retainLocalOnlyAliases(previous.verifiedAliases, aliases, localOnly) : aliases;
    if (!sameVerifiedAliases(previous.verifiedAliases, remembered)) {
      next = { ...next, verifiedAliases: Object.fromEntries(remembered) };
    }
  }
  if (next === previous || !writeSidebarOwnerStorage(key, owner.dataOwnerId, JSON.stringify(next))) return false;
  for (const listener of listeners.get(owner.dataOwnerId) ?? []) listener();
  return true;
}

function sameVerifiedAliases(saved: Record<string, string> | undefined, live: ReadonlyMap<string, string>): boolean {
  return Object.keys(saved ?? {}).length === live.size && [...live].every(([source, target]) => saved?.[source] === target);
}

function organizationDeviceTuple(source: string): [string | null, string] | null {
  let tuple: unknown;
  try { tuple = JSON.parse(source); } catch { return null; }
  if (!Array.isArray(tuple) || tuple.length !== 2 || typeof tuple[1] !== 'string' ||
      (tuple[0] !== null && typeof tuple[0] !== 'string')) return null;
  return [tuple[0], tuple[1]];
}

export function useTeammateOrganization(ownerId: string | null, singletonCindyDeviceKey?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const verifiedCloud = useCompanionCloud(true);
  const displayCloud = useCompanionCloud();
  const devices = useDeviceLinkDeviceList();
  const authDeviceId = useCurrentAuthDeviceId();
  const authoritativeDevices = useDeviceLinkDeviceListAuthoritative();
  const revokedDevices = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot, revokedDevicesStore.getSnapshot);
  const canRefreshAliases = verifiedCloud.enabled && verifiedCloud.__companionCloudStateVersion !== 1;
  const unavailableOnDevice = !verifiedCloud.enabled && verifiedCloud.humanActorId ? verifiedCloud.selfDeviceId : null;
  const useStoredAliases = !canRefreshAliases && !unavailableOnDevice;
  const linkedDevices = useMemo(() => new Set(!canRefreshAliases && authoritativeDevices ? (devices ?? [])
    .filter(device => !device.isSelf && device.controlEnabled && device.remoteControlEnabled && !revokedDevices.has(device.deviceId))
    .map(device => device.deviceId) : []), [canRefreshAliases, authoritativeDevices, devices, revokedDevices]);
  const aliases = useMemo(() => teammateCloudOrganizationAliases(verifiedCloud), [verifiedCloud]);
  const localOnlyKeys = useMemo(() => {
    const self = verifiedCloud.selfDeviceId;
    const local = new Map<string, string>();
    const remote = new Map<string, string>();
    if (!self) return { local, remote };
    for (const { botId } of verifiedCloud.localOnly ?? []) {
      if (verifiedCloud.demotedBotIds.includes(botId) || verifiedCloud.actors.some(actor => actor.externalId === botId)) continue;
      local.set(taskBotKey({ id: botId }), taskBotKey({ id: botId, deviceId: self }));
    }
    const claimed = new Set(verifiedCloud.actors.map(actor => taskBotKey({ id: actor.externalId, deviceId: actor.homeDeviceId ?? undefined })));
    const activeActorIds = new Set(verifiedCloud.actors.map(actor => actor.id));
    for (const { actorId, botId, deviceId } of verifiedCloud.disabledRemoteHomes ?? []) {
      if (deviceId === self || activeActorIds.has(actorId)) continue;
      const deviceKey = taskBotKey({ id: botId, deviceId });
      if (claimed.has(deviceKey)) remote.delete(deviceKey);
      else remote.set(deviceKey, cloudTeammateOrganizationKey(actorId));
      claimed.add(deviceKey);
    }
    return { local, remote };
  }, [verifiedCloud]);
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
      cached = undefined;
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
  const selfDeviceId = verifiedCloud.selfDeviceId ?? devices?.find(device => device.isSelf)?.deviceId ?? authDeviceId;
  const storedLocalAliases = useMemo(() => {
    const retained = new Map<string, string>();
    if (!useStoredAliases || !saved.verifiedAliases) return retained;
    for (const [source, target] of Object.entries(saved.verifiedAliases)) {
      const tuple = organizationDeviceTuple(source);
      if (!tuple) continue;
      const [deviceId, botId] = tuple;
      if (!deviceId || (selfDeviceId && deviceId !== selfDeviceId) || verifiedCloud.demotedBotIds.includes(botId)) continue;
      const localKey = taskBotKey({ id: botId });
      if (saved.verifiedAliases[localKey] === target) retained.set(localKey, target);
    }
    return retained;
  }, [useStoredAliases, saved.verifiedAliases, selfDeviceId, verifiedCloud.demotedBotIds]);
  const rememberedAliases = useMemo(() => retainLocalOnlyAliases(saved.verifiedAliases, aliases, localOnlyKeys),
    [saved.verifiedAliases, aliases, localOnlyKeys]);
  const persistedAliases = useMemo(() => verifiedCloud.__companionCloudStateVersion === 1
    ? new Map([...Object.entries(saved.verifiedAliases ?? {}), ...aliases])
    : rememberedAliases,
  [verifiedCloud.__companionCloudStateVersion, saved.verifiedAliases, aliases, rememberedAliases]);
  const migrationAliases = useMemo(() => aliasesForOrganization(saved, aliases, singletonCindyDeviceKey), [saved, aliases, singletonCindyDeviceKey]);
  const migrated = useMemo(() => migrateTeammateOrganizationKeys(saved, migrationAliases), [saved, migrationAliases]);
  const displayAliases = useMemo(() => aliasesForOrganization(saved, aliases, singletonCindyDeviceKey, true), [saved, aliases, singletonCindyDeviceKey]);
  const organization = useMemo(() => migrateTeammateOrganizationKeys(saved, displayAliases), [saved, displayAliases]);
  useEffect(() => {
    const canPersistAliases = canRefreshAliases || verifiedCloud.__companionCloudStateVersion === 1;
    if (raw !== null && owner.dataOwnerId === ownerId && canPersistAliases &&
        (migrated !== saved || !sameVerifiedAliases(saved.verifiedAliases, persistedAliases))) {
      updateTeammateOrganization(owner, null, persistedAliases, true, singletonCindyDeviceKey, localOnlyKeys);
    }
  }, [raw, owner, ownerId, migrated, saved, aliases, persistedAliases, canRefreshAliases, verifiedCloud.__companionCloudStateVersion, singletonCindyDeviceKey, localOnlyKeys]);
  const update = useCallback((action: TeammateOrganizationAction | null, expectedOwner = owner, aggregateCindyMemberKeys?: readonly string[]) => {
    const canPersistAliases = canRefreshAliases || verifiedCloud.__companionCloudStateVersion === 1;
    return expectedOwner.dataOwnerId === ownerId && updateTeammateOrganization(
      expectedOwner, action, canPersistAliases ? persistedAliases : aliases, canPersistAliases, singletonCindyDeviceKey, localOnlyKeys, aggregateCindyMemberKeys,
    );
  }, [owner, ownerId, aliases, persistedAliases, canRefreshAliases, verifiedCloud.__companionCloudStateVersion, singletonCindyDeviceKey, localOnlyKeys]);
  const resolveBuddyKey = useCallback((key: string) => {
    const resolved = displayAliases.get(key) ?? key;
    if (!canRefreshAliases) {
      const target = saved.verifiedAliases?.[resolved];
      if (!target) return resolved;
      const tuple = organizationDeviceTuple(resolved);
      if (!tuple) return resolved;
      const [deviceId, botId] = tuple;
      if (deviceId === null) {
        if (!unavailableOnDevice) return storedLocalAliases.get(resolved) ?? resolved;
        return !verifiedCloud.demotedBotIds.includes(botId) &&
          saved.verifiedAliases?.[taskBotKey({ id: botId, deviceId: unavailableOnDevice })] === target ? target : resolved;
      }
      if (revokedDevices.has(deviceId)) return resolved;
      if (deviceId === displayCloud.selfDeviceId && localCompanionNeedsRecovery(displayCloud, botId)) {
        const actor = cloudCompanionAt(displayCloud, deviceId, botId);
        return deviceId === selfDeviceId && actor && cloudTeammateOrganizationKey(actor.id) === target &&
          saved.verifiedAliases?.[taskBotKey({ id: botId })] === target ? target : resolved;
      }
      return deviceId !== selfDeviceId &&
        (!authoritativeDevices || linkedDevices.has(deviceId)) ? target : resolved;
    }
    return localOnlyKeys.local.has(resolved) || localOnlyKeys.remote.has(resolved) ? rememberedAliases.get(resolved) ?? resolved : resolved;
  }, [displayAliases, displayCloud, canRefreshAliases, saved.verifiedAliases, storedLocalAliases, unavailableOnDevice, linkedDevices,
    selfDeviceId, revokedDevices, authoritativeDevices, verifiedCloud.demotedBotIds, localOnlyKeys, rememberedAliases]);
  const buddyOrganizationKey = useCallback((bot: Parameters<typeof taskBotKey>[0]) =>
    resolveBuddyKey(taskBotKey(bot)), [resolveBuddyKey]);
  const isRetainedCloudBuddy = useCallback((bot: Parameters<typeof taskBotKey>[0]) => {
    const source = taskBotKey(bot);
    if (!canRefreshAliases) return resolveBuddyKey(source) !== source;
    if (bot.deviceId) return false;
    return localOnlyKeys.local.has(source) && rememberedAliases.has(source);
  }, [canRefreshAliases, resolveBuddyKey, localOnlyKeys, rememberedAliases]);
  return { organization, update, buddyOrganizationKey, resolveBuddyKey, isRetainedCloudBuddy };
}
