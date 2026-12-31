import { groupPluginMarketId } from "./groupPluginShare";
import { mergePublicMarketPreview, type GroupPluginPreview, type PublicMarketPreview } from "@cindy/maker-shared/botGroupChat";
import { pluginMarketCategory, type PluginMarketCategory } from "@cindy/maker-shared/plugin-market-categories";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/auth/AuthContext";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from "@/auth/authOwnerGeneration";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import type { RemoteResourceHostTarget } from "@/device-link/remoteResources";
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from "@/device-link/selfHostedRelayRouting";
import { coldStartRelayKey } from "@/session/mobileColdStartCache";
import { createPluginManagementClient, pluginManagementErrorCode, type PluginManagementClient, type MobileMarketInstallEntry } from "./pluginManagementClient";
import {
  marketItemMatchesPlugin, samePluginMarketSourceIdentity, type ManagedMarketDetail, type ManagedMarketItem,
} from "./pluginManagementTypes";
import {
  PLUGIN_MARKET_QUERY_MAX, pluginMarketErrorKey, pluginMarketIconUri, pluginMarketMatchesFilter, pluginMarketOrganizationErrorKey,
  pluginMarketFilterCount, pluginMarketRequest, pluginMarketSourceUnverified, type PluginMarketCounts, type PluginMarketFilter, type PluginMarketPage,
} from "./pluginMarketCatalog";
import { usePluginCheckConclusions, usePluginManagement, usePluginPendingChecks } from "./usePluginManagement";
import { pluginManagementSlotFor, pluginOperationHold, usePluginManagementSlot, type PluginSlotToken } from "./pluginManagementSlot";

const MARKET_REFRESH_MS = 30_000;
const CACHED_LISTS = 6;
const MAX_CACHED_PROBES = 32;
const MAX_CACHED_DETAILS = 24;
const SEARCH_DEBOUNCE_MS = 300;
const PLUGIN_CHANGE_COALESCE_MS = 500;
const pendingInstalls = new Map<string, InstallAttempt>();
let nextAttemptId = 0;
const MAX_EMPTY_CHAIN = 3;

interface MarketModuleCache {
  ownerAccountKey: string;
  ownerGeneration: number;
  relayKey: string;
  relayGeneration: number;
  probes: Map<string, "supported" | "outdated">;
  lists: Map<string, CatalogList>;
  counts: Map<string, CountsEntry>;
  details: Map<string, { deviceId: string; accountGeneration: number; detail?: ManagedMarketDetail; at: number; preview?: PublicMarketPreview }>;
}

let marketModuleCache: MarketModuleCache | null = null;

function createMarketModuleCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
): MarketModuleCache {
  return {
    ownerAccountKey: owner.accountKey,
    ownerGeneration: owner.generation,
    relayKey,
    relayGeneration,
    probes: new Map(),
    lists: new Map(),
    counts: new Map(),
    details: new Map(),
  };
}

function marketCacheScope(owner: MobileAuthOwnerGeneration, relayKey: string, relayGeneration: number, accountGeneration: number, deviceId?: string) {
  return JSON.stringify([owner.accountKey, owner.generation, relayKey, relayGeneration, accountGeneration, deviceId ?? ""]);
}

function currentMarketCache() {
  const cache = marketModuleCache;
  const owner = getMobileAuthOwner();
  if (!cache || owner.switching || cache.ownerAccountKey !== owner.accountKey || cache.ownerGeneration !== owner.generation
    || cache.relayKey !== coldStartRelayKey(getActiveSelfHostedRelay()) || cache.relayGeneration !== getSelfHostedRelayRouteGeneration()) return;
  return cache;
}

export function publicMarketPreviewWriter(accountGeneration: number, deviceId = "") {
  const owner = getMobileAuthOwner();
  const cache = getMarketModuleCache(owner, coldStartRelayKey(getActiveSelfHostedRelay()), getSelfHostedRelayRouteGeneration());
  if (!cache) return;
  const scope = marketCacheScope(owner, cache.relayKey, cache.relayGeneration, accountGeneration, deviceId);
  const at = Date.now();
  return (plugin: GroupPluginPreview, url?: string) => {
    if (cache !== currentMarketCache()) return;
    const key = JSON.stringify([scope, deviceId, plugin.pluginId]);
    const entry = cache.details.get(key);
    putBoundedMap(cache.details, key, {
      ...entry, deviceId, accountGeneration, at: entry?.at ?? 0,
      preview: mergePublicMarketPreview(entry?.preview, plugin, at, MAX_CACHED_DETAILS, url),
    }, MAX_CACHED_DETAILS);
  };
}

export function peekPublicMarketShare(url: string, accountGeneration: number, deviceId?: string) {
  const cache = currentMarketCache();
  if (!cache) return;
  const since = Date.now() - MARKET_REFRESH_MS;
  for (const entry of cache.details.values()) {
    if (entry.accountGeneration !== accountGeneration || (deviceId && entry.deviceId !== deviceId)
      || !entry.preview?.shares.some(link => link.url === url && link.at > since)) continue;
    const item = peekPublicMarketItem(entry.preview.plugin.pluginId, accountGeneration, entry.deviceId);
    return item ? publicMarketCard(item) : entry.preview.plugin;
  }
}

export function publicMarketCard(item: ManagedMarketItem | GroupPluginPreview): GroupPluginPreview {
  if (!('sourceType' in item)) return item;
  return { pluginId: item.pluginId, name: item.name, description: item.description,
    icon: pluginMarketIconUri(item, 'thumbnailUrl') ?? pluginMarketIconUri(item) };
}

export function peekPublicMarketItem(pluginId: string, accountGeneration: number, deviceId?: string) {
  const cache = currentMarketCache();
  if (!cache) return;
  const current = (entry: { deviceId: string; accountGeneration: number }) =>
    entry.accountGeneration === accountGeneration && (!deviceId || entry.deviceId === deviceId);
  const matches = (item: ManagedMarketItem) => item.pluginId === pluginId && item.scope === "public" && item.sourceType === "server";
  let latest = Date.now() - MARKET_REFRESH_MS;
  let found: ManagedMarketItem | GroupPluginPreview | undefined;
  for (const entry of cache.details.values()) {
    if (!current(entry)) continue;
    if (entry.detail && entry.at > latest && matches(entry.detail)) {
      found = entry.detail;
      latest = entry.at;
    }
    if (entry.preview && entry.preview.at > latest && entry.preview.plugin.pluginId === pluginId) {
      found = entry.preview.plugin;
      latest = entry.preview.at;
    }
  }
  for (const list of cache.lists.values()) {
    if (!current(list) || !list.at || list.at <= latest) continue;
    const item = list.items.find(matches);
    if (item) { found = item; latest = list.at; }
  }
  return found;
}

export function clearPluginMarketCache(): void {
  marketModuleCache = null;
}

function getMarketModuleCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
): MarketModuleCache | null {
  if (owner.switching || !owner.accountKey.trim()) return null;
  if (
    !marketModuleCache
    || marketModuleCache.ownerAccountKey !== owner.accountKey
    || marketModuleCache.ownerGeneration !== owner.generation
    || marketModuleCache.relayKey !== relayKey
    || marketModuleCache.relayGeneration !== relayGeneration
  ) {
    marketModuleCache = createMarketModuleCache(owner, relayKey, relayGeneration);
  }
  return marketModuleCache;
}

function putBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearPluginMarketCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearPluginMarketCache();
});

export type PluginMarketStatus = "noComputer" | "offline" | "loading" | "outdated" | "failed" | "ready";
export type PluginMarketRowState =
  | { kind: "idle" }
  | { kind: "waiting" }
  | { kind: "installing" }
  | { kind: "unknown" }
  | { kind: "failed"; messageKey: string }
  | { kind: "conflict" }
  | { kind: "sourceUnverified" }
  | { kind: "installed" };
interface CatalogList {
  key: string;
  accountGeneration: number;
  deviceId: string;
  token: number;
  status: "loading" | "ready" | "failed";
  items: ManagedMarketItem[];
  nextCursor: string | null;
  loadingMore: boolean;
  meta: Omit<PluginMarketPage, "items" | "nextCursor" | "counts"> | null;
  at: number;
}
interface CountsEntry { key: string; deviceId: string; counts: PluginMarketCounts | null; customSourceNames: string[]; at: number }
interface InstallAttempt {
  id: number;
  token: PluginSlotToken;
  target: RemoteResourceHostTarget;
  item: ManagedMarketItem;
  installSource?: MobileMarketInstallEntry;
  detail?: ManagedMarketDetail;
  started: boolean;
  confirmed: boolean;

}
export interface PluginMarketDetailState {
  item: ManagedMarketItem;
  target: RemoteResourceHostTarget;
  installSource?: MobileMarketInstallEntry;
  detail?: ManagedMarketDetail;
  loading: boolean;
  failed: boolean;
  interrupted?: boolean;
}
export interface UsePluginMarketOptions {
  initialPlugin?: string;
  organizationShare?: boolean;
  onInitialPluginError?: () => void;
  visible: boolean;
  focused: boolean;
  targets: readonly RemoteResourceHostTarget[];
  isOnline(target: RemoteResourceHostTarget): boolean;
  installedDeviceId: string;
  query: string;
  onInstallStart?: () => void;
}

function useDebounced(value: string, delay: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (!value.trim()) { setDebounced(value); return; }
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function usePluginMarket(options: UsePluginMarketOptions) {
  const { invoke, connectionEpoch, onRemoteResourceChanged } = useDeviceLink();
  const { accountGeneration } = useAuth();
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const owner = useRef(getMobileAuthOwner()).current;
  const storageKey = `cindy.pluginMarketDevice.v1.${owner.accountKey}`;
  const { targets, isOnline, installedDeviceId, visible, focused } = options;
  const onInstallStart = useRef(options.onInstallStart);
  onInstallStart.current = options.onInstallStart;

  const attemptOwner = `${owner.accountKey}\u0000${owner.generation}`;
  const [install, setInstallState] = useState<InstallAttempt | null>(() => {
    const kept = pendingInstalls.get(attemptOwner);
    return kept && pluginManagementSlotFor(owner).holds(kept.token) ? kept : null;
  });
  const installRef = useRef(install);
  installRef.current = install;
  const setInstall = useCallback((attempt: InstallAttempt | null) => {
    if (attempt) pendingInstalls.set(attemptOwner, attempt);
    else if (installRef.current && pendingInstalls.get(attemptOwner)?.id === installRef.current.id) pendingInstalls.delete(attemptOwner);
    setInstallState(attempt);
  }, [attemptOwner]);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const errorKey = (deviceId: string, pluginId: string) => JSON.stringify([deviceId, pluginId]);

  const [choice, setChoice] = useState<string>();
  const [remembered, setRemembered] = useState<string>();
  const [pinned, setPinned] = useState<string>();
  const [preferenceRead, setPreferenceRead] = useState(false);
  useEffect(() => {
    let disposed = false;
    void AsyncStorage.getItem(storageKey).then((value) => {
      if (!disposed && isMobileAuthOwnerCurrent(owner) && typeof value === "string" && value.length <= 256) setRemembered(value);
    }).catch(() => { }).finally(() => { if (!disposed) setPreferenceRead(true); });
    return () => { disposed = true; };
  }, [storageKey, owner]);
  useEffect(() => { if (installedDeviceId) setChoice(undefined); }, [installedDeviceId]);
  const has = (id: string | undefined) => !!id && targets.some((host) => host.deviceId === id);
  const onlineId = (id: string | undefined) => {
    const host = id ? targets.find((candidate) => candidate.deviceId === id) : undefined;
    return !!host && isOnline(host);
  };
  const autoPick = onlineId(remembered) ? remembered : targets.find((host) => isOnline(host))?.deviceId;
  const visibleNow = useRef(visible);
  visibleNow.current = visible;
  useEffect(() => { if (visible && preferenceRead && !has(pinned) && autoPick) setPinned(autoPick); }, [visible, preferenceRead, pinned, autoPick, targets]);
  const automatic = has(pinned) ? pinned! : autoPick ?? (has(remembered) ? remembered! : targets[0]?.deviceId);
  const explicit = install ? install.target.deviceId : has(choice) ? choice! : has(installedDeviceId) ? installedDeviceId : undefined;
  const deviceId = explicit ?? (preferenceRead ? automatic : undefined);
  const target = install ? install.target : targets.find((host) => host.deviceId === deviceId);
  const online = !!target && isOnline(target);

  const selectDevice = useCallback((id: string) => {
    if (installRef.current || !targets.some((host) => host.deviceId === id)) return;
    setChoice(id);
    setRemembered(id);
    if (isMobileAuthOwnerCurrent(owner)) void AsyncStorage.setItem(storageKey, id).catch(() => {});
  }, [targets, owner, storageKey]);

  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const cacheScope = marketCacheScope(owner, relayKey, relayGeneration, accountGeneration, deviceId);
  const scope = JSON.stringify([cacheScope, connectionEpoch]);
  const liveScope = useRef(scope);
  liveScope.current = scope;
  const moduleCache = getMarketModuleCache(owner, relayKey, relayGeneration);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const activeRef = useRef(false);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const foregroundRef = useRef(foreground);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      foregroundRef.current = next === "active";
      setForeground(next === "active");
    });
    return () => subscription.remove();
  }, []);
  const readsOpen = () => mounted.current && activeRef.current && foregroundRef.current;
  const readCancelled = (error: unknown) => !readsOpen() || pluginManagementErrorCode(error) === "PLUGIN_MANAGEMENT_STALE";
  const client = useMemo<PluginManagementClient | null>(() => deviceId
    ? createPluginManagementClient({ invoke, deviceId, isCurrent: () => readsOpen() && liveScope.current === scope })
    : null, [deviceId, invoke, scope]);
  const active = visible && focused && online && foreground && !!client;
  activeRef.current = active;

  const [probe, setProbe] = useState<{ scope: string; cacheScope: string; status: "loading" | "supported" | "outdated" | "failed" } | undefined>(() => {
    const cached = moduleCache?.probes.get(cacheScope);
    return cached ? { scope, cacheScope, status: cached } : undefined;
  });
  const probeGeneration = useRef(0);
  const readProbe = useCallback(async () => {
    if (!client) return;
    const probeScope = scope, probeCacheScope = cacheScope, generation = ++probeGeneration.current;
    const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtStart = getSelfHostedRelayRouteGeneration();
    const latest = () => mounted.current && probeGeneration.current === generation && liveScope.current === probeScope;
    const cached = moduleCache?.probes.get(probeCacheScope);
    setProbe((current) => {
      if (current?.cacheScope === probeCacheScope && current.status === "supported") {
        return { scope: probeScope, cacheScope: probeCacheScope, status: "supported" };
      }
      if (cached === "supported") {
        return { scope: probeScope, cacheScope: probeCacheScope, status: "supported" };
      }
      return { scope: probeScope, cacheScope: probeCacheScope, status: "loading" };
    });
    try {
      const status = (await client.capability(latest)) === "unsupported" ? "outdated"
        : (await client.catalogPaging(latest)) ? "supported" : "outdated";
      if (
        isMobileAuthOwnerCurrent(owner)
        && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
        && getSelfHostedRelayRouteGeneration() === relayGenAtStart
      ) {
        const targetCache = getMarketModuleCache(owner, relayKeyAtStart, relayGenAtStart);
        if (targetCache) putBoundedMap(targetCache.probes, probeCacheScope, status, MAX_CACHED_PROBES);
      }
      if (latest()) setProbe({ scope: probeScope, cacheScope: probeCacheScope, status });
    } catch (error) {
      if (!latest()) return;
      if (readCancelled(error)) setProbe((current) => current?.scope === probeScope && current.status === "loading" ? undefined : current);
      else setProbe({ scope: probeScope, cacheScope: probeCacheScope, status: "failed" });
    }
  }, [cacheScope, client, moduleCache, owner, scope]);
  useEffect(() => {
    if (active) return;
    probeGeneration.current += 1;
    setProbe((current) => current?.status === "loading" ? undefined : current);
  }, [active]);
  useEffect(() => {
    if (active && probe?.scope !== scope) void readProbe();
  }, [active, scope, probe?.scope, readProbe]);
  const wasOnline = useRef(online);
  useEffect(() => {
    const cameBack = online && !wasOnline.current;
    wasOnline.current = online;
    if (cameBack && active && probe?.scope === scope && (probe.status === "outdated" || probe.status === "failed")) void readProbe();
  }, [online, active, scope, probe, readProbe]);
  const cachedProbeStatus = moduleCache?.probes.get(cacheScope);
  const probeStatus = probe?.scope === scope
    ? probe.status
    : probe?.cacheScope === cacheScope && probe.status === "supported"
      ? "supported"
      : cachedProbeStatus ?? "loading";
  const reprobed = useRef<string | undefined>(undefined);
  const reprobe = useCallback((error: unknown, readScope: string) => {
    if (pluginManagementErrorCode(error) !== "INVALID_PARAMS" || liveScope.current !== readScope
      || reprobed.current === readScope) return;
    reprobed.current = readScope;
    void readProbe();
  }, [readProbe]);

  const [filter, setFilterState] = useState<PluginMarketFilter>("official");
  const debouncedQuery = useDebounced(options.query, SEARCH_DEBOUNCE_MS).trim().slice(0, PLUGIN_MARKET_QUERY_MAX);
  const searching = !!options.query.trim();
  const [selectedCategory, setSelectedCategory] = useState<PluginMarketCategory>("all");
  const showCategories = searching || filter === "all" || filter === "official" || filter === "community";
  const category = showCategories ? selectedCategory : "all";
  const liveCategory = useRef(category);
  liveCategory.current = category;
  const request = pluginMarketRequest(filter, debouncedQuery);
  const listKey = JSON.stringify([cacheScope, request.scope, debouncedQuery]);
  const countsKey = JSON.stringify([cacheScope, debouncedQuery]);
  const liveListKey = useRef(listKey);
  liveListKey.current = listKey;
  const liveCountsKey = useRef(countsKey);
  liveCountsKey.current = countsKey;
  const liveFilter = useRef(filter);
  liveFilter.current = filter;
  const liveQuery = useRef("");
  liveQuery.current = options.query.trim().slice(0, PLUGIN_MARKET_QUERY_MAX);
  const fallbackListsRef = useRef(new Map<string, CatalogList>());
  const fallbackCountsRef = useRef(new Map<string, CountsEntry>());
  const lists = { current: moduleCache?.lists ?? fallbackListsRef.current };
  const counts = { current: moduleCache?.counts ?? fallbackCountsRef.current };
  const followUpAllowed = (list: CatalogList, query: string, publisher?: PluginMarketFilter) => readsOpen()
    && lists.current.get(list.key) === list && sameView(liveListKey, list.key, query)
    && (publisher === undefined || (query ? "all" : liveFilter.current) === publisher);
  const sameView = (live: { current: string }, key: string, query: string) => live.current === key && liveQuery.current === query;
  const publisher: PluginMarketFilter = debouncedQuery ? "all" : filter;
  const chain = useRef(0);
  const revalidatedListsRef = useRef(new Set<string>());
  const revalidatedCountsRef = useRef(new Set<string>());
  const remember = <T,>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key); map.set(key, value);
    while (map.size > CACHED_LISTS) map.delete(map.keys().next().value!);
  };
  const readPage = useCallback(async (list: CatalogList, cursor: string | null, publisher: PluginMarketFilter, token = list.token, chained = false) => {
    if (!client) return;
    const readScope = scope;
    const current = () => mounted.current && liveScope.current === readScope && lists.current.get(list.key) === list
      && list.token === token;
    const abandon = () => {
      if (lists.current.get(list.key) !== list || list.token !== token) return;
      if (cursor) list.loadingMore = false;
      else if (list.status === "loading") { list.status = list.items.length ? "ready" : "failed"; list.at = 0; }
    };
    try {
      const ticket = () => current() && (cursor ? followUpAllowed(list, debouncedQuery, chained ? publisher : undefined)
        : sameView(liveListKey, list.key, debouncedQuery));
      const page = await client.catalog({ query: debouncedQuery, scope: request.scope, cursor, limit: request.limit,
        excludeInstalled: true, counts: false }, ticket);
      if (!current()) { abandon(); return; }
      const known = new Set(cursor ? list.items.map((item) => item.pluginId) : []);
      const fresh = page.items.filter((item) => !known.has(item.pluginId) && item.installState !== "installed"
        && item.installState !== "update-available");
      list.items = cursor ? [...list.items, ...fresh] : fresh;
      list.nextCursor = page.nextCursor;
      list.meta = { unavailableReason: page.unavailableReason, customSourceNames: page.customSourceNames,
        organizationAccessError: page.organizationAccessError,
        unavailableCustomSourceNames: cursor && list.meta
          ? [...new Set([...list.meta.unavailableCustomSourceNames, ...page.unavailableCustomSourceNames])]
          : page.unavailableCustomSourceNames };
      list.status = "ready"; list.loadingMore = false; list.at = Date.now();
      rerender();
      const purpose = liveCategory.current;
      const contributed = fresh.some(item => pluginMarketMatchesFilter(item, publisher)
        && (purpose === "all" || pluginMarketCategory(item) === purpose));
      if (page.nextCursor && !contributed && (purpose !== "all" || publisher === "official" || publisher === "community")
        && chain.current < MAX_EMPTY_CHAIN && followUpAllowed(list, debouncedQuery, publisher)) {
        chain.current += 1;
        list.loadingMore = true;
        await readPage(list, page.nextCursor, publisher, token, true);
      } else chain.current = 0;
    } catch (error) {
      if (!current() || !(cursor ? followUpAllowed(list, debouncedQuery) : sameView(liveListKey, list.key, debouncedQuery))) {
        abandon();
        return;
      }
      if (cursor) list.loadingMore = false; else list.status = "failed";
      chain.current = 0;
      rerender();
      reprobe(error, readScope);
    }
  }, [client, scope, debouncedQuery, request.scope, request.limit, reprobe]);
  const startList = useCallback((force: boolean) => {
    const existing = lists.current.get(listKey);
    const revalidatedInMount = revalidatedListsRef.current.has(listKey);
    if (existing && !force && (existing.status === "loading" || (revalidatedInMount && existing.status === "ready" && Date.now() - existing.at < MARKET_REFRESH_MS))) {
      remember(lists.current, listKey, existing);
      return Promise.resolve();
    }
    if (!deviceId) return Promise.resolve();
    revalidatedListsRef.current.add(listKey);
    const list: CatalogList = { key: listKey, deviceId, accountGeneration, token: 0, status: "loading", items: existing?.items ?? [], nextCursor: null,
      loadingMore: false, meta: existing?.meta ?? null, at: 0 };
    remember(lists.current, listKey, list);
    chain.current = 0;
    rerender();
    return readPage(list, null, publisher);
  }, [listKey, deviceId, accountGeneration, readPage, publisher]);
  const readCounts = useCallback(async (force: boolean) => {
    if (!client || !deviceId) return;
    const existing = counts.current.get(countsKey);
    const revalidatedInMount = revalidatedCountsRef.current.has(countsKey);
    if (existing && !force && revalidatedInMount && Date.now() - existing.at < MARKET_REFRESH_MS) return;
    revalidatedCountsRef.current.add(countsKey);
    const entry: CountsEntry = { key: countsKey, deviceId, counts: existing?.counts ?? null,
      customSourceNames: existing?.customSourceNames ?? [], at: Date.now() };
    remember(counts.current, countsKey, entry);
    const readScope = scope;
    try {
      const page = await client.catalog({ query: debouncedQuery, scope: "all", limit: 1, excludeInstalled: true, counts: true },
        () => counts.current.get(countsKey) === entry && liveScope.current === readScope
          && sameView(liveCountsKey, countsKey, debouncedQuery));
      if (counts.current.get(countsKey) !== entry) return;
      if (liveScope.current !== readScope) { entry.at = 0; return; }
      entry.counts = page.counts; entry.customSourceNames = page.customSourceNames;
      rerender();
    } catch {
      if (counts.current.get(countsKey) === entry) entry.at = 0;
    }
  }, [client, deviceId, countsKey, debouncedQuery, scope]);
  const ready = active && probeStatus === "supported";
  const [countsTick, setCountsTick] = useState(0);
  const settled = debouncedQuery === options.query.trim().slice(0, PLUGIN_MARKET_QUERY_MAX);
  const lastConnectionEpochRef = useRef(connectionEpoch);
  useEffect(() => {
    if (lastConnectionEpochRef.current === connectionEpoch) return;
    lastConnectionEpochRef.current = connectionEpoch;
    for (const entry of lists.current.values()) {
      if (entry.deviceId === deviceId) entry.at = 0;
    }
    for (const entry of counts.current.values()) {
      if (entry.deviceId === deviceId) entry.at = 0;
    }
    setCountsTick((tick) => tick + 1);
  }, [connectionEpoch, deviceId]);
  useEffect(() => {
    if (!ready || !settled) return;
    void startList(false);
    void readCounts(false);
  }, [ready, settled, listKey, countsKey, startList, readCounts, countsTick]);

  const list = lists.current.get(listKey);
  const countEntry = counts.current.get(countsKey);
  const marketCounts = countEntry?.counts ?? null;
  const customSourceNames = list?.meta?.customSourceNames.length ? list.meta.customSourceNames : countEntry?.customSourceNames ?? [];
  const filters: Array<{ value: PluginMarketFilter; count?: number }> = (["all", "official", "community", "organization", "custom"] as const)
    .filter((value) => value === "organization" ? (pluginMarketFilterCount(marketCounts, value) ?? 0) > 0 || filter === value
      : value === "custom" ? customSourceNames.length > 0 || filter === value : true)
    .map((value) => ({ value, count: pluginMarketFilterCount(marketCounts, value) }));
  const setFilter = useCallback((value: PluginMarketFilter) => setFilterState(value), []);
  const effectiveFilter: PluginMarketFilter = searching ? "all" : filter;
  const items = settled ? (list?.items ?? []).filter((item) => pluginMarketMatchesFilter(item, effectiveFilter)
    && (category === "all" || pluginMarketCategory(item) === category)) : [];
  const total = !settled ? undefined : category !== "all"
    ? list?.status === "ready" && !list.nextCursor ? items.length : undefined
    : searching ? marketCounts?.all : pluginMarketFilterCount(marketCounts, filter);

  const status: PluginMarketStatus = !targets.length ? "noComputer" : !deviceId ? "loading" : !online ? "offline"
    : probeStatus === "outdated" ? "outdated" : probeStatus === "failed" ? "failed"
      : probeStatus === "loading" || !settled || !list || (list.status === "loading" && !list.items.length) ? "loading"
        : list.status === "failed" && !list.items.length ? "failed" : "ready";
  const loadMore = useCallback(() => {
    const current = lists.current.get(listKey);
    if (!ready || !current || current.status !== "ready" || current.loadingMore || !current.nextCursor
      || !followUpAllowed(current, debouncedQuery)) return;
    current.loadingMore = true;
    rerender();
    void readPage(current, current.nextCursor, publisher);
  }, [ready, listKey, readPage, publisher, debouncedQuery]);
  function setCategory(value: PluginMarketCategory) {
    liveCategory.current = value;
    setSelectedCategory(value);
    if (value !== "all" && list?.nextCursor && !list.items.some(item =>
      pluginMarketMatchesFilter(item, effectiveFilter) && pluginMarketCategory(item) === value)) loadMore();
  }
  const refresh = useCallback(async () => {
    if (!active) return;
    if (probeStatus !== "supported") { await readProbe(); return; }
    await Promise.all([startList(true), readCounts(true)]);
  }, [active, probeStatus, readProbe, startList, readCounts]);

  const [detail, setDetail] = useState<PluginMarketDetailState | null>(null);
  const liveDetail = useRef(detail);
  liveDetail.current = detail;
  useEffect(() => { if (!visible && !detail) setPinned(undefined); }, [visible, !detail]);
  const detailRead = useRef(0);
  const readDetail = useCallback(async (item: ManagedMarketItem, host: RemoteResourceHostTarget, installSource?: MobileMarketInstallEntry) => {
    const generation = ++detailRead.current;
    const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtStart = getSelfHostedRelayRouteGeneration();
    const detailCacheKey = JSON.stringify([cacheScope, host.deviceId, item.pluginId]);
    const cachedDetail = moduleCache?.details.get(detailCacheKey)?.detail;
    setDetail(cachedDetail
      ? { item: cachedDetail, target: host, detail: cachedDetail, loading: false, failed: false, installSource }
      : { item, target: host, loading: true, failed: false, installSource });
    if (!client || client.deviceId !== host.deviceId || !isOnline(host)) {
      if (!cachedDetail) setDetail({ item, target: host, loading: false, failed: false, installSource });
      return;
    }
    try {
      const value = await client.detail(item.pluginId, () => generation === detailRead.current);
      if (
        isMobileAuthOwnerCurrent(owner)
        && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
        && getSelfHostedRelayRouteGeneration() === relayGenAtStart
      ) {
        const targetCache = getMarketModuleCache(owner, relayKeyAtStart, relayGenAtStart);
        if (targetCache) {
          putBoundedMap(targetCache.details, detailCacheKey, {
            preview: targetCache.details.get(detailCacheKey)?.preview,
            deviceId: host.deviceId,
            accountGeneration,
            detail: value,
            at: Date.now(),
          }, MAX_CACHED_DETAILS);
        }
      }
      if (generation === detailRead.current) setDetail({ item: value, target: host, detail: value, loading: false, failed: false, installSource });
    } catch (error) {
      if (generation !== detailRead.current) return;
      if (cachedDetail) {
        setDetail({ item: cachedDetail, target: host, detail: cachedDetail, loading: false, failed: false, installSource });
        return;
      }
      setDetail(readCancelled(error) ? { item, target: host, loading: false, failed: false, interrupted: true, installSource }
        : { item, target: host, loading: false, failed: true, installSource });
    }
  }, [cacheScope, client, isOnline, moduleCache, owner, accountGeneration]);
  const openDetail = useCallback((item: ManagedMarketItem) => {
    if (target) void readDetail(item, target, searching ? 'market_search' : 'market_list');
  }, [readDetail, target, searching]);
  const closeDetail = useCallback(() => { detailRead.current += 1; setDetail(null); }, []);
  useEffect(() => {
    if (active && detail?.interrupted && detail.target.deviceId === deviceId) void readDetail(detail.item, detail.target, detail.installSource);
  }, [active, detail?.interrupted, deviceId, readDetail]);
  const initialPluginRead = useRef<number | "settled" | null>(null);
  useEffect(() => {
    detailRead.current += 1;
    initialPluginRead.current = null;
    setDetail(null);
  }, [cacheScope, options.initialPlugin, options.organizationShare]);
  useEffect(() => {
    if (initialPluginRead.current === detailRead.current) {
      detailRead.current += 1;
      initialPluginRead.current = null;
    }
  }, [active, scope]);

  useEffect(() => {
    const id = options.initialPlugin;
    if (!id || initialPluginRead.current !== null || !active || !client || !target || probeStatus !== "supported") return;
    const generation = ++detailRead.current;
    initialPluginRead.current = generation;
    const current = () => readsOpen() && liveScope.current === scope && detailRead.current === generation;
    const organization = options.organizationShare;
    void (organization ? Promise.resolve(id) : groupPluginMarketId(id)).then(async marketId => {
      if (!current()) return;
      const value = await client.detail(marketId, current);
      if (!current()) return;
      initialPluginRead.current = "settled";
      if (value.sourceType !== "server" || value.scope !== (organization ? "organization" : "public")) { options.onInitialPluginError?.(); return; }
      setDetail({ item: value, detail: value, target, loading: false, failed: false, installSource: "market_detail" });
    }).catch(() => {
      if (!current()) return;
      initialPluginRead.current = "settled";
      options.onInitialPluginError?.();
    });
  }, [active, client, target, probeStatus, scope, options.initialPlugin, options.organizationShare, options.onInitialPluginError]);

  const management = usePluginManagement(install?.target.deviceId, install ? isOnline(install.target) : false,
    focused, install ? `plugin-market:${install.id}` : "plugin-market", false, "installed");
  const { slot, holderOn } = usePluginManagementSlot();
  const checks = usePluginPendingChecks();
  const conclusions = usePluginCheckConclusions();
  const checkFor = (pluginId: string) => checks.find((check) => check.entry === "market-install"
    && check.who.deviceId === deviceId && check.who.pluginId === pluginId);
  const handedOver = useRef(install?.started ? install.id : 0);
  const operationSeen = useRef(0);
  const startInstall = useCallback((item: ManagedMarketItem, known?: ManagedMarketDetail, entry?: MobileMarketInstallEntry) => {
    if (installRef.current || !target || !online || probeStatus !== "supported" || item.installState !== "not-installed"
      || pluginMarketSourceUnverified(known ?? item)) return;
    const token = slot.tryAcquire("market-install", { name: item.name, deviceId: target.deviceId, deviceName: target.deviceName,
      pluginId: item.pluginId, ghostId: item.ghostId });
    if (!token) return;
    onInstallStart.current?.();
    setRowErrors(({ [errorKey(target.deviceId, item.pluginId)]: _removed, ...rest }) => rest);
    const installSource = entry ?? (searching ? 'market_search' : 'market_list');
    const attempt = { id: ++nextAttemptId, token, target, item, detail: known, installSource, started: false, confirmed: false };
    installRef.current = attempt;
    setInstall(attempt);
  }, [target, online, probeStatus, slot, searching]);
  useEffect(() => () => {
    const attempt = installRef.current;
    if (attempt && handedOver.current !== attempt.id) slot.release(attempt.token);
  }, [slot]);
  const finish = useCallback((attempt: InstallAttempt, messageKey?: string) => {
    if (installRef.current?.id !== attempt.id) return;
    setInstall(null);
    installRef.current = null;
    if (visibleNow.current || liveDetail.current) setPinned(attempt.target.deviceId);
    slot.release(attempt.token);
    if (messageKey) setRowErrors((current) => ({ ...current, [errorKey(attempt.target.deviceId, attempt.item.pluginId)]: messageKey }));
  }, [slot]);
  const invalidateComputer = useCallback((changedOn: string, installedPluginId?: string) => {
    for (const [key, entry] of [...lists.current]) {
      if (entry.deviceId !== changedOn) continue;
      entry.token += 1;
      if (installedPluginId) entry.items = entry.items.filter((item) => item.pluginId !== installedPluginId);
      entry.loadingMore = false;
      entry.at = 0;
      if (entry.status === "loading") {
        if (entry.items.length) entry.status = "ready"; else lists.current.delete(key);
      }
    }
    for (const entry of counts.current.values()) if (entry.deviceId === changedOn) entry.at = 0;
    if (marketModuleCache) {
      for (const [key, entry] of [...marketModuleCache.details.entries()]) {
        if (entry.deviceId === changedOn) marketModuleCache.details.delete(key);
      }
    }
    setCountsTick((tick) => tick + 1);
  }, []);
  useEffect(() => {
    const changed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onRemoteResourceChanged((source, payload) => {
      if (payload.collectionId !== "plugins") return;
      changed.add(source);
      timer ??= setTimeout(() => {
        timer = undefined;
        const devices = [...changed];
        changed.clear();
        if (mounted.current) for (const device of devices) invalidateComputer(device);
      }, PLUGIN_CHANGE_COALESCE_MS);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [onRemoteResourceChanged, invalidateComputer]);
  useEffect(() => {
    const attempt = install, state = management.state, controller = management.controller;
    if (!attempt || attempt.started || !state || !controller) return;
    if (!state.online) { finish(attempt, "plugins.actionFailed"); return; }
    if (state.capability === "unsupported") { finish(attempt, "plugins.market.outdatedShort"); return; }
    if (state.errorCode && !state.snapshot) { finish(attempt, pluginMarketErrorKey(state.errorCode)); return; }
    if (state.capability !== "supported" || !state.snapshot || state.busy) return;
    if (state.snapshot.ghosts.some((ghost) => marketItemMatchesPlugin(attempt.item, ghost))) {
      finish(attempt, "plugins.market.errors.stateChanged");
      return;
    }
    const started = { ...attempt, started: true };
    installRef.current = started;
    setInstall(started);
    const mine = () => installRef.current?.id === attempt.id;
    const current = () => mounted.current && mine() && slot.holds(attempt.token);
    void (async () => {
      let value = attempt.detail;
      if (!value) {
        try {
          value = await createPluginManagementClient({ invoke, deviceId: attempt.target.deviceId, isCurrent: current })
            .detail(attempt.item.pluginId);
        } catch (error) {
          if (current()) finish(attempt, pluginMarketErrorKey(pluginManagementErrorCode(error)));
          return;
        }
      }
      if (!current()) return;
      if (value.releaseId !== attempt.item.releaseId) { finish(attempt, "plugins.management.releaseChanged"); return; }
      if (pluginMarketSourceUnverified(value)) { finish(attempt, "plugins.market.sourceUnverified"); return; }
      const chosen = (attempt.detail ?? attempt.item).sourceIdentity;
      if (value.sourceType !== "server" && !samePluginMarketSourceIdentity(value.sourceIdentity, chosen)) {
        finish(attempt, "plugins.market.sourceChanged");
        return;
      }
      handedOver.current = attempt.id;
      await controller.install(value, undefined, pluginOperationHold(slot, attempt.token), attempt.installSource);
      const after = controller.getState();
      if (mine() && !after.operationId && after.outcome === "idle")
        finish(attempt, pluginMarketErrorKey(after.errorCode ?? "PLUGIN_MANAGEMENT_STALE"));
    })();
  }, [install, management.state, management.controller, finish, invoke, slot]);
  useEffect(() => {
    const attempt = install, state = management.state, controller = management.controller;
    if (!attempt?.started || !state || !controller) return;
    if (state.operationId) operationSeen.current = attempt.id;
    const live = controller.getState();
    if (handedOver.current === attempt.id && !["succeeded", "failed", "cancelled"].includes(state.outcome)
      && (controller.pendingCheck()?.waiting || (operationSeen.current === attempt.id && !live.operationId && !live.busy))) {
      finish(attempt);
      return;
    }
    if (state.outcome === "confirmation" && !attempt.confirmed) {
      const next = { ...attempt, confirmed: true };
      installRef.current = next;
      setInstall(next);
    } else if (state.outcome === "failed") finish(attempt, pluginMarketErrorKey(state.errorCode));
    else if (state.outcome === "cancelled") finish(attempt);
    else if (state.outcome === "succeeded") finish(attempt);
  }, [install, management.state, management.controller, finish]);
  const applied = useRef(new Set<string>());
  useEffect(() => {
    for (const conclusion of conclusions) {
      if (conclusion.entry !== "market-install" || !conclusion.who.pluginId) continue;
      const { deviceId: on, pluginId } = conclusion.who;
      const succeeded = conclusion.result === "succeeded" || conclusion.result === "installed";
      if (succeeded) {
        if (applied.current.has(conclusion.operationId + ":done")) continue;
        applied.current.add(conclusion.operationId + ":done");
        invalidateComputer(on, pluginId);
        const open = liveDetail.current;
        if (open && open.item.pluginId === pluginId && open.target.deviceId === on)
          void readDetail({ ...open.item, installState: "installed" }, open.target, open.installSource);
        continue;
      }
      const key = conclusion.operationId + ":" + conclusion.result;
      if (conclusion.shown || applied.current.has(key)) continue;
      applied.current.add(key);
      const note = conclusion.result === "notInstalled" ? "plugins.market.unconfirmedNotInstalled"
        : conclusion.result === "mismatch" ? "plugins.market.unconfirmedMismatch"
        : conclusion.result === "legacy" ? "plugins.market.unconfirmedLegacy"
          : conclusion.result === "failed" ? pluginMarketErrorKey(conclusion.errorCode) : undefined;
      if (note) setRowErrors((current) => ({ ...current, [errorKey(on, pluginId)]: note }));
    }
  }, [conclusions, invalidateComputer]);
  const rowState = (item: ManagedMarketItem): PluginMarketRowState => {
    if (install?.item.pluginId === item.pluginId && install.target.deviceId === deviceId) {
      const outcome = management.state?.outcome;
      if (outcome === "unknown") return { kind: "unknown" };
      if (install.confirmed && (outcome === "running" || outcome === "succeeded")) return { kind: "installing" };
      return { kind: "waiting" };
    }
    const check = checkFor(item.pluginId);
    if (check) return check.awaitingYou ? { kind: "waiting" }
      : check.waiting || check.state.outcome === "unknown" ? { kind: "unknown" }
      : check.state.outcome === "confirmation" ? { kind: "waiting" } : { kind: "installing" };
    if (item.installState === "not-installed" && pluginMarketSourceUnverified(item)) return { kind: "sourceUnverified" };
    const failure = deviceId ? rowErrors[errorKey(deviceId, item.pluginId)] : undefined;
    if (failure) return { kind: "failed", messageKey: failure };
    if (item.installState === "conflict") return { kind: "conflict" };
    if (item.installState === "installed" || item.installState === "update-available") return { kind: "installed" };
    return { kind: "idle" };
  };
  const checkResult = useCallback(async (item?: ManagedMarketItem) => {
    const attempt = installRef.current, controller = management.controller;
    if (attempt && controller && (!item || attempt.item.pluginId === item.pluginId)) { await controller.reconcile(); return; }
    if (item) await checkFor(item.pluginId)?.verify();
  }, [management.controller, checks, deviceId]);

  return {
    target, online, targets, selectDevice,
    filter, filters, setFilter, searching, category, setCategory, showCategories,
    status, items, total,
    hasMore: !!list?.nextCursor && list.status === "ready",
    loadingMore: !!list?.loadingMore,
    refreshing: !!list && list.status === "loading" && list.items.length > 0,
    loadMore, refresh,
    invalidate: invalidateComputer,
    notices: {
      stale: settled && list?.status === "failed" && list.items.length > 0,
      unavailable: !!list?.meta?.unavailableReason,
      organizationKey: pluginMarketOrganizationErrorKey(list?.meta?.organizationAccessError),
      unavailableCustomSources: list?.meta?.unavailableCustomSourceNames ?? [],
    },
    rowState,
    installBusy: !!install,
    canInstall: online && probeStatus === "supported" && !install && !holderOn(target?.deviceId),
    install: startInstall,
    checkResult,
    detail, openDetail, closeDetail,
    retryDetail: () => { if (detail) void readDetail(detail.item, detail.target, detail.installSource); },
    confirmation: install && management.state && management.controller
      ? { state: management.state, controller: management.controller, deviceName: install.target.deviceName }
      : null,
  };
}
export type PluginMarketModel = ReturnType<typeof usePluginMarket>;
