import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import type {
  PluginMarketItem,
  PluginMarketLocalIconRequest,
  PluginMarketLocalIconResult,
} from '../../../../shared/pluginMarket';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { ghostPluginIconSource, isLegacyScaffoldIcon } from './ghostPluginViewModel';
import {
  isPluginMarketCustomIconKey,
  pluginMarketCustomIconSourceToken,
} from '../../../../shared/pluginMarket';

type LocalIconStatus = 'idle' | 'queued' | 'loading' | 'loaded' | 'missing' | 'retryable';

interface LocalIconSnapshot {
  status: LocalIconStatus;
  dataUrl?: string;
}

interface LocalIconRecord {
  request: PluginMarketLocalIconRequest;
  snapshot: LocalIconSnapshot;
  listeners: Set<() => void>;
  pinCount: number;
  lastUsed: number;
  dataSize: number;
  retryCount: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  loadAttempt: number;
}

interface LocalIconBatchEntry {
  record: LocalIconRecord;
  attempt: number;
}

const EMPTY_SNAPSHOT: LocalIconSnapshot = Object.freeze({ status: 'idle' });
const BATCH_SIZE = 8;
const RECORD_CACHE_LIMIT = 128;
const DATA_URL_CACHE_BUDGET = 16 * 1024 * 1024;
const LOCAL_ICON_REQUEST_TIMEOUT_MS = 10_000;
const MAX_UNSETTLED_LOCAL_ICON_REQUESTS = 2;
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;
const records = new Map<string, LocalIconRecord>();
const queuedKeys = new Set<string>();
const transportBlockedKeys = new Set<string>();
const unsettledLocalIconRequests = new Map<object, string>();
let flushScheduled = false;
let flushInFlight = false;
let pruneScheduled = false;
let totalDataSize = 0;

function requestKey(request: PluginMarketLocalIconRequest): string {
  return `${request.pluginId}:${request.expectedIconKey}`;
}

function requestSourceKey(request: PluginMarketLocalIconRequest): string {
  return pluginMarketCustomIconSourceToken(request.expectedIconKey) ?? request.pluginId;
}

function hasUnsettledRequestForSource(sourceKey: string): boolean {
  for (const unsettledSourceKey of unsettledLocalIconRequests.values()) {
    if (unsettledSourceKey === sourceKey) return true;
  }
  return false;
}

function recordFor(request: PluginMarketLocalIconRequest): LocalIconRecord {
  const key = requestKey(request);
  const existing = records.get(key);
  if (existing) return existing;
  const created: LocalIconRecord = {
    request,
    snapshot: EMPTY_SNAPSHOT,
    listeners: new Set(),
    pinCount: 0,
    lastUsed: Date.now(),
    dataSize: 0,
    retryCount: 0,
    retryTimer: null,
    loadAttempt: 0,
  };
  records.set(key, created);
  scheduleRecordPrune();
  return created;
}

function canRemoveRecord(record: LocalIconRecord): boolean {
  return (
    record.pinCount === 0 &&
    record.listeners.size === 0 &&
    record.snapshot.status !== 'queued' &&
    record.snapshot.status !== 'loading'
  );
}

function removeRecord(record: LocalIconRecord): void {
  if (!canRemoveRecord(record)) return;
  if (record.retryTimer !== null) {
    clearTimeout(record.retryTimer);
    record.retryTimer = null;
  }
  queuedKeys.delete(requestKey(record.request));
  transportBlockedKeys.delete(requestKey(record.request));
  if (record.dataSize > 0) {
    totalDataSize -= record.dataSize;
    record.dataSize = 0;
  }
  records.delete(requestKey(record.request));
}

function pruneRecords(): void {
  if (records.size <= RECORD_CACHE_LIMIT) return;
  const candidates = [...records.values()]
    .filter(canRemoveRecord)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const record of candidates) {
    removeRecord(record);
    if (records.size <= RECORD_CACHE_LIMIT) break;
  }
}

function scheduleRecordPrune(): void {
  if (pruneScheduled) return;
  pruneScheduled = true;
  queueMicrotask(() => {
    pruneScheduled = false;
    pruneRecords();
  });
}

function publish(record: LocalIconRecord, snapshot: LocalIconSnapshot): void {
  if (record.dataSize > 0) {
    totalDataSize -= record.dataSize;
    record.dataSize = 0;
  }
  record.snapshot = snapshot;
  if (snapshot.status === 'loaded' && snapshot.dataUrl) {
    record.dataSize = snapshot.dataUrl.length;
    totalDataSize += record.dataSize;
  }
  record.lastUsed = Date.now();
  for (const listener of record.listeners) listener();
}

function evictUnpinnedData(): void {
  if (totalDataSize <= DATA_URL_CACHE_BUDGET) return;
  const candidates = [...records.values()]
    .filter((record) => record.pinCount === 0 && record.snapshot.status === 'loaded')
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const record of candidates) {
    publish(record, EMPTY_SNAPSHOT);
    if (totalDataSize <= DATA_URL_CACHE_BUDGET) break;
  }
}

function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => void flushQueue());
}

function queueRecord(record: LocalIconRecord): void {
  if (record.snapshot.status !== 'idle' && record.snapshot.status !== 'retryable') {
    return;
  }
  if (record.retryTimer !== null) return;
  transportBlockedKeys.delete(requestKey(record.request));
  publish(record, { status: 'queued' });
  queuedKeys.add(requestKey(record.request));
  scheduleFlush();
}

function scheduleRetry(record: LocalIconRecord): void {
  if (record.pinCount === 0 || record.retryTimer !== null) return;
  const delay = RETRY_DELAYS_MS[record.retryCount];
  if (delay === undefined) {
    publish(record, { status: 'missing' });
    return;
  }
  record.retryCount += 1;
  record.retryTimer = setTimeout(() => {
    record.retryTimer = null;
    queueRecord(record);
  }, delay);
}

function markRetryable(record: LocalIconRecord): void {
  publish(record, { status: 'retryable' });
  scheduleRetry(record);
}

function parkForTransportCapacity(record: LocalIconRecord): void {
  publish(record, { status: 'retryable' });
  transportBlockedKeys.add(requestKey(record.request));
}

function wakeTransportBlockedRecords(): void {
  for (const key of [...transportBlockedKeys]) {
    const record = records.get(key);
    transportBlockedKeys.delete(key);
    if (record?.pinCount && record.snapshot.status === 'retryable' && record.retryTimer === null) {
      queueRecord(record);
    }
  }
  pruneRecords();
}

function localIconsWithinTimeoutFromPromise(
  request: Promise<PluginMarketLocalIconResult[]>,
): Promise<PluginMarketLocalIconResult[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('custom marketplace icon request timed out')),
      LOCAL_ICON_REQUEST_TIMEOUT_MS,
    );
  });
  return Promise.race([request, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<PluginMarketLocalIconResult[]>;
}

function trackUnsettledLocalIconRequest(
  request: Promise<PluginMarketLocalIconResult[]>,
  marketKey: string,
): void {
  const token = {};
  unsettledLocalIconRequests.set(token, marketKey);
  const release = () => {
    if (!unsettledLocalIconRequests.delete(token)) return;
    wakeTransportBlockedRecords();
  };
  void request.then(
    () => release(),
    () => release(),
  );
}
function applyResult(record: LocalIconRecord, result: PluginMarketLocalIconResult): void {
  if (result.status === 'loaded') {
    publish(record, { status: 'loaded', dataUrl: result.dataUrl });
    evictUnpinnedData();
    pruneRecords();
    return;
  }
  if (result.status === 'missing') {
    publish(record, { status: 'missing' });
    pruneRecords();
    return;
  }
  markRetryable(record);
  pruneRecords();
}

async function flushQueue(): Promise<void> {
  flushScheduled = false;
  if (flushInFlight) return;
  const batch: LocalIconBatchEntry[] = [];
  if (unsettledLocalIconRequests.size >= MAX_UNSETTLED_LOCAL_ICON_REQUESTS) {
    for (const key of queuedKeys) {
      queuedKeys.delete(key);
      const record = records.get(key);
      if (!record || record.snapshot.status !== 'queued') continue;
      parkForTransportCapacity(record);
    }
    pruneRecords();
    return;
  }
  const pendingKeys = [...queuedKeys];
  const firstPendingRecord = pendingKeys
    .map((key) => records.get(key))
    .find(
      (record): record is LocalIconRecord =>
        record?.snapshot.status === 'queued' &&
        !hasUnsettledRequestForSource(requestSourceKey(record.request)),
    );
  if (!firstPendingRecord) {
    for (const key of pendingKeys) {
      queuedKeys.delete(key);
      const record = records.get(key);
      if (record?.snapshot.status === 'queued') parkForTransportCapacity(record);
    }
    pruneRecords();
    return;
  }
  const batchSource = requestSourceKey(firstPendingRecord.request);
  for (const key of pendingKeys) {
    queuedKeys.delete(key);
    const record = records.get(key);
    if (!record || record.snapshot.status !== 'queued') continue;
    if (requestSourceKey(record.request) !== batchSource) {
      queuedKeys.add(key);
      continue;
    }
    publish(record, { status: 'loading' });
    batch.push({ record, attempt: (record.loadAttempt += 1) });
    if (batch.length === BATCH_SIZE) break;
  }
  if (batch.length === 0) return;

  let ipcRequest: Promise<PluginMarketLocalIconResult[]>;
  try {
    ipcRequest = window.electronAPI.pluginMarket.localIcons(
      batch.map(({ record }) => record.request),
    );
  } catch {
    for (const { record, attempt } of batch) {
      if (record.loadAttempt === attempt) markRetryable(record);
    }
    if (queuedKeys.size > 0) scheduleFlush();
    return;
  }

  trackUnsettledLocalIconRequest(ipcRequest, batchSource);
  flushInFlight = true;
  try {
    const results = await localIconsWithinTimeoutFromPromise(ipcRequest);
    const byKey = new Map(results.map((result) => [requestKey(result), result]));
    for (const { record, attempt } of batch) {
      if (record.loadAttempt !== attempt) continue;
      const result = byKey.get(requestKey(record.request));
      if (result) applyResult(record, result);
      else markRetryable(record);
    }
  } catch {
    for (const { record, attempt } of batch) {
      if (record.loadAttempt === attempt) markRetryable(record);
    }
  } finally {
    flushInFlight = false;
    pruneRecords();
    if (queuedKeys.size > 0) scheduleFlush();
  }
}

function subscribe(request: PluginMarketLocalIconRequest | null, listener: () => void): () => void {
  if (!request) return () => undefined;
  const record = recordFor(request);
  record.listeners.add(listener);
  return () => {
    record.listeners.delete(listener);
    pruneRecords();
  };
}

function snapshot(request: PluginMarketLocalIconRequest | null): LocalIconSnapshot {
  return request ? recordFor(request).snapshot : EMPTY_SNAPSHOT;
}

function pin(request: PluginMarketLocalIconRequest): () => void {
  const record = recordFor(request);
  record.pinCount += 1;
  record.lastUsed = Date.now();
  queueRecord(record);
  return () => {
    record.pinCount = Math.max(0, record.pinCount - 1);
    if (record.pinCount === 0 && record.retryTimer !== null) {
      clearTimeout(record.retryTimer);
      record.retryTimer = null;
    }
    evictUnpinnedData();
    pruneRecords();
  };
}

function reportDecodeFailure(request: PluginMarketLocalIconRequest): void {
  const record = recordFor(request);
  markRetryable(record);
}

function reportDecodeSuccess(request: PluginMarketLocalIconRequest): void {
  const record = recordFor(request);
  record.retryCount = 0;
}

const SERVER_ICON_CACHE_LIMIT = 512;
const SERVER_ICON_MISS_TTL_MS = 60_000;
let serverIconOwnerKey = '';
interface ServerIconCacheEntry {
  url: string | null;
  expiresAt?: number;
}
const serverIconResolved = new Map<string, ServerIconCacheEntry>();
const serverIconPending = new Map<string, Promise<string | null>>();

function scopedServerIconMap(): Map<string, ServerIconCacheEntry> {
  const owner = getDataOwnerGeneration();
  const key = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  if (key !== serverIconOwnerKey) {
    serverIconOwnerKey = key;
    serverIconResolved.clear();
    serverIconPending.clear();
  }
  return serverIconResolved;
}

function readServerIconEntry(
  map: Map<string, ServerIconCacheEntry>,
  key: string,
): ServerIconCacheEntry | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

function setServerIconResolved(
  map: Map<string, ServerIconCacheEntry>,
  key: string,
  value: ServerIconCacheEntry,
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > SERVER_ICON_CACHE_LIMIT) map.delete(map.keys().next().value!);
}

function lookupServerMarketIcon(
  sha256: string,
  variant: 'thumb' | 'full',
  url: string | undefined,
): Promise<string | null> {
  const resolver = window.electronAPI?.pluginMarket?.cachedServerIcon;
  if (typeof resolver !== 'function') return Promise.resolve(null);
  const owner = getDataOwnerGeneration();
  const map = scopedServerIconMap();
  const key = `${variant}:${sha256}`;
  const pendingKey = JSON.stringify([key, url]);
  const inFlight = serverIconPending.get(pendingKey);
  if (inFlight) return inFlight;
  const run = Promise.resolve(resolver({ sha256, variant, url: url ?? null, fetch: Boolean(url) }))
    .catch(() => null)
    .then((hit) => {
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      const currentMap = scopedServerIconMap();
      if (currentMap === map) {
        setServerIconResolved(
          map,
          key,
          hit ? { url: hit } : { url: null, expiresAt: Date.now() + SERVER_ICON_MISS_TTL_MS },
        );
      }
      return hit;
    })
    .finally(() => {
      if (serverIconPending.get(pendingKey) === run) serverIconPending.delete(pendingKey);
    });
  serverIconPending.set(pendingKey, run);
  return run;
}

export interface CachedServerIconSource {
  sha256?: string | null;
  url?: string | null;
  thumbnailUrl?: string | null;
}

export function usePluginMarketIcon(
  item:
    | (Pick<PluginMarketItem, 'pluginId' | 'sourceType'> & {
        icon?: CachedServerIconSource | null;
        customIconKey?: string;
      })
    | null
    | undefined,
  { deferUntilVisible }: { deferUntilVisible: boolean },
) {
  const request = useMemo<PluginMarketLocalIconRequest | null>(
    () =>
      item &&
      item.sourceType !== 'server' &&
      item.customIconKey &&
      isPluginMarketCustomIconKey(item.customIconKey)
        ? { pluginId: item.pluginId, expectedIconKey: item.customIconKey }
        : null,
    [item?.customIconKey, item?.pluginId, item?.sourceType],
  );
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [nearViewport, setNearViewport] = useState(
    () => !deferUntilVisible || typeof IntersectionObserver === 'undefined',
  );
  const [seenRemoteIcon, setSeenRemoteIcon] = useState(false);
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const [failedCachedUrl, setFailedCachedUrl] = useState<string>();
  const thumbnail = deferUntilVisible && !request ? (item?.icon?.thumbnailUrl ?? undefined) : undefined;
  const activeThumbnail = thumbnail === failedThumbnail ? undefined : thumbnail;
  const serverSha256 =
    !request && item?.sourceType === 'server' && item.icon?.sha256 ? item.icon.sha256 : null;
  const serverVariant: 'thumb' | 'full' = activeThumbnail ? 'thumb' : 'full';
  const serverRemoteUrl = activeThumbnail ?? item?.icon?.url ?? undefined;
  const serverCacheKey = serverSha256 ? `${serverVariant}:${serverSha256}` : null;
  const alternateCacheKey = serverSha256
    ? `${serverVariant === 'full' ? 'thumb' : 'full'}:${serverSha256}`
    : null;
  const hasServerCacheApi =
    typeof window !== 'undefined' &&
    typeof window.electronAPI?.pluginMarket?.cachedServerIcon === 'function';
  const serverMap = hasServerCacheApi ? scopedServerIconMap() : null;
  const mapEntry = serverCacheKey && serverMap ? readServerIconEntry(serverMap, serverCacheKey) : undefined;
  const alternateEntry =
    alternateCacheKey && serverMap ? readServerIconEntry(serverMap, alternateCacheKey) : undefined;
  const hasInstantServerHit = Boolean(mapEntry?.url && mapEntry.url !== failedCachedUrl);
  const observeCard = deferUntilVisible && Boolean(request || (item?.icon?.url && !hasInstantServerHit));

  useEffect(() => {
    if (!observeCard) {
      setNearViewport(true);
      return;
    }
    if (!target || typeof IntersectionObserver === 'undefined') {
      setNearViewport(typeof IntersectionObserver === 'undefined');
      return;
    }
    setNearViewport(false);
    const observer = new IntersectionObserver(
      (entries) => {
        const isNear = entries.some((entry) => entry.isIntersecting);
        if (request) setNearViewport(isNear);
        else if (isNear) {
          setSeenRemoteIcon(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [observeCard, request, target]);

  const subscribeToRequest = useCallback(
    (listener: () => void) => subscribe(request, listener),
    [request],
  );
  const getSnapshot = useCallback(() => snapshot(request), [request]);
  const current = useSyncExternalStore(subscribeToRequest, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!request || !nearViewport) return;
    return pin(request);
  }, [nearViewport, request]);

  const remoteReady =
    !deferUntilVisible || seenRemoteIcon || hasInstantServerHit || typeof IntersectionObserver === 'undefined';
  const [cachedServer, setCachedServer] = useState<{ key: string; requestUrl: string | undefined; url: string | null } | null>(null);

  useEffect(() => {
    if (!serverSha256 || !serverCacheKey || !remoteReady || !hasServerCacheApi) return;
    if (readServerIconEntry(scopedServerIconMap(), serverCacheKey)) return;
    let live = true;
    void lookupServerMarketIcon(serverSha256, serverVariant, serverRemoteUrl).then((url) => {
      if (live) setCachedServer({ key: serverCacheKey, requestUrl: serverRemoteUrl, url });
    });
    return () => {
      live = false;
    };
  }, [hasServerCacheApi, remoteReady, serverCacheKey, serverRemoteUrl, serverSha256, serverVariant]);

  const resolvedCachedServerUrl =
    serverCacheKey && hasServerCacheApi
      ? cachedServer?.key === serverCacheKey
        ? cachedServer.url
        : (mapEntry?.url ?? null)
      : null;
  const activeCachedServerUrl =
    resolvedCachedServerUrl && resolvedCachedServerUrl !== failedCachedUrl
      ? resolvedCachedServerUrl
      : undefined;
  const alternateCachedServerUrl =
    alternateEntry?.url && alternateEntry.url !== failedCachedUrl
      ? alternateEntry.url
      : undefined;
  const serverLookupPending = Boolean(
    serverCacheKey &&
    hasServerCacheApi &&
    !(cachedServer?.key === serverCacheKey && cachedServer.requestUrl === serverRemoteUrl) &&
    !mapEntry,
  );

  const onIconLoadError = useCallback(
    (fallback?: () => void) => {
      if (request) reportDecodeFailure(request);
      else if (activeCachedServerUrl) {
        if (serverCacheKey) scopedServerIconMap().delete(serverCacheKey);
        setFailedCachedUrl(activeCachedServerUrl);
      } else if (activeThumbnail) setFailedThumbnail(activeThumbnail);
      else fallback?.();
    },
    [request, activeCachedServerUrl, serverCacheKey, activeThumbnail],
  );
  const onIconLoad = useCallback(() => {
    if (request) reportDecodeSuccess(request);
  }, [request]);

  const iconSha256 = item?.icon?.sha256 ?? undefined;
  const resolvedIconUrl = ghostPluginIconSource(
    request && current.status === 'loaded'
      ? current.dataUrl
      : request
        ? undefined
        : remoteReady && !serverLookupPending
          ? activeCachedServerUrl ?? activeThumbnail ?? item?.icon?.url ?? undefined
          : undefined,
    request ? undefined : iconSha256,
  );
  const placeholderIconDataUrl = ghostPluginIconSource(
    !request && alternateCachedServerUrl && alternateCachedServerUrl !== resolvedIconUrl
      ? alternateCachedServerUrl
      : undefined,
    request ? undefined : iconSha256,
  );

  const legacyScaffoldIcon =
    isLegacyScaffoldIcon(item?.icon?.url ?? undefined, iconSha256) ||
    isLegacyScaffoldIcon(item?.icon?.thumbnailUrl ?? undefined);
  const iconPending = request
    ? current.status !== 'loaded' && current.status !== 'missing'
    : !legacyScaffoldIcon &&
      (serverLookupPending || (!remoteReady && Boolean(item?.icon?.url || item?.icon?.thumbnailUrl)));
  const iconAbsent = !resolvedIconUrl && !iconPending;
  return {
    containerRef: setTarget,
    iconDataUrl: resolvedIconUrl,
    placeholderIconDataUrl,
    iconAbsent,
    onIconLoad,
    onIconLoadError,
  };
}

export function useCachedServerIcon(
  icon: CachedServerIconSource | null | undefined,
  options: { deferUntilVisible?: boolean } = {},
) {
  const source = useMemo(
    () => (icon && (icon.url || icon.sha256) ? { pluginId: '', sourceType: 'server' as const, icon } : null),
    [icon?.sha256, icon?.thumbnailUrl, icon?.url],
  );
  return usePluginMarketIcon(source, { deferUntilVisible: options.deferUntilVisible ?? false });
}

export function useProjectedInstalledPluginIcon({
  iconDataUrl,
  localIconDataUrl,
  marketItem,
}: {
  iconDataUrl?: string;
  localIconDataUrl?: string;
  marketItem?: Pick<PluginMarketItem, 'pluginId' | 'sourceType' | 'icon' | 'customIconKey'> | null;
}) {
  const projectedMarketIcon =
    marketItem?.sourceType === 'server' &&
    marketItem.icon &&
    iconDataUrl &&
    iconDataUrl === ghostPluginIconSource(marketItem.icon.url, marketItem.icon.sha256)
      ? marketItem
      : null;
  const cachedMarketIcon = usePluginMarketIcon(projectedMarketIcon, { deferUntilVisible: false });
  const resolvedIconDataUrl = projectedMarketIcon
    ? (cachedMarketIcon.iconDataUrl ?? localIconDataUrl)
    : iconDataUrl;
  const placeholderIconDataUrl =
    cachedMarketIcon.placeholderIconDataUrl ?? (resolvedIconDataUrl ? localIconDataUrl : undefined);
  const iconAbsent = !projectedMarketIcon && !resolvedIconDataUrl;
  return {
    projectedMarketIcon,
    iconDataUrl: resolvedIconDataUrl,
    placeholderIconDataUrl,
    iconAbsent,
    onIconLoad: projectedMarketIcon ? cachedMarketIcon.onIconLoad : undefined,
    onIconLoadError: projectedMarketIcon ? cachedMarketIcon.onIconLoadError : undefined,
  };
}

export function __resetPluginMarketIconStoreForTest(): void {
  for (const record of records.values()) {
    if (record.retryTimer !== null) clearTimeout(record.retryTimer);
  }
  records.clear();
  queuedKeys.clear();
  transportBlockedKeys.clear();
  unsettledLocalIconRequests.clear();
  serverIconOwnerKey = '';
  serverIconResolved.clear();
  serverIconPending.clear();

  flushScheduled = false;
  flushInFlight = false;
  pruneScheduled = false;
  totalDataSize = 0;
}

export function __pluginMarketIconStoreStatsForTest(): {
  records: number;
  loadedDataSize: number;
  unsettledRequests: number;
} {
  return {
    records: records.size,
    loadedDataSize: totalDataSize,
    unsettledRequests: unsettledLocalIconRequests.size,
  };
}
