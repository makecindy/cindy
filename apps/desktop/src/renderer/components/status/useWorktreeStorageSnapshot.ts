import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useWorktreeStorageVisibility } from '@/hooks/useWorktreeStorageVisibility';
import { readWorktreeCandidates } from '@/lib/worktreeStorageReads';
import type { WorktreeCandidateSize, WorktreeCleanupCandidatesResponse, WorktreeStoragePageRequest } from '../../../shared/worktreeWorkspaceClutter';
import { applyCandidateSize, measureCandidateSizes } from './worktreeCandidateSizes';
import { normalizeWorktreePathKey } from './worktreeStorageModel';

const SNAPSHOT_CACHE_TTL_MS = 45_000;
const SNAPSHOT_CACHE_STALE_RETENTION_MS = 5 * 60_000;
export const MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES = 24;
const MAX_KNOWN_SESSION_REPO_ENTRIES = 256;

interface CachedSnapshotEntry {
  data: WorktreeCleanupCandidatesResponse;
  fetchedAt: number;
  invalidated?: boolean;
}

interface InFlightRequestEntry {
  promise: Promise<WorktreeCleanupCandidatesResponse | null>;
  epoch: number;
  cacheKey: string;
  page: string;
  invalidated?: boolean;
}

interface ActiveHookSubscriber {
  cacheKey: string;
  repoKey: string;
  getResolvedRepoKey: () => string;
  isCurrentlyCleaning: () => boolean;
}

const snapshotCache = new Map<string, CachedSnapshotEntry>();
const inFlightRequests = new Map<string, InFlightRequestEntry>();
const requestEpochs = new Map<string, number>();
const activeCleanActions = new Map<string, string>();
const knownSessionRepoKeys = new Map<string, string>();
const storeListeners = new Set<() => void>();
const activeHookSubscribers = new Set<ActiveHookSubscriber>();
let globalEpoch = 0;
let storeRevision = 0;
let lastObservedOwnerPrefix = '';
let sharedWorktreeChangedUnsubscribe: (() => void) | null = null;

function emitStoreChange(): void {
  storeRevision += 1;
  for (const listener of storeListeners) {
    listener();
  }
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getStoreRevision(): number {
  return storeRevision;
}

function makeOwnerPrefix(owner: DataOwnerGeneration): string {
  return `${owner.dataOwnerId ?? ''}:${owner.generation}:`;
}

function makeCacheKey(owner: DataOwnerGeneration, baseRepo: string): string {
  return `${makeOwnerPrefix(owner)}${normalizeWorktreePathKey(baseRepo)}`;
}

function makeCleanActionKey(owner: DataOwnerGeneration, normalizedRepoKey: string): string {
  return `${makeOwnerPrefix(owner)}${normalizedRepoKey}`;
}

function pruneSnapshotCaches(owner: DataOwnerGeneration, now = Date.now()): void {
  const ownerPrefix = makeOwnerPrefix(owner);
  if (lastObservedOwnerPrefix && lastObservedOwnerPrefix !== ownerPrefix) {
    knownSessionRepoKeys.clear();
  }
  lastObservedOwnerPrefix = ownerPrefix;

  const mountedCacheKeys = new Set<string>();
  for (const sub of activeHookSubscribers) {
    mountedCacheKeys.add(sub.cacheKey);
  }

  for (const [key, entry] of snapshotCache) {
    const maxAge = mountedCacheKeys.has(key) ? Infinity : SNAPSHOT_CACHE_TTL_MS;
    if (!key.startsWith(ownerPrefix) || now - entry.fetchedAt > maxAge) {
      snapshotCache.delete(key);
    }
  }
  while (snapshotCache.size > MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotCache.delete(oldestKey);
  }

  for (const key of inFlightRequests.keys()) {
    if (!key.startsWith(ownerPrefix)) {
      inFlightRequests.delete(key);
    }
  }
  for (const key of activeCleanActions.keys()) {
    if (!key.startsWith(ownerPrefix)) {
      activeCleanActions.delete(key);
    }
  }

  for (const key of requestEpochs.keys()) {
    if (!key.startsWith(ownerPrefix) || (!snapshotCache.has(key) && ![...inFlightRequests.values()].some(request => request.cacheKey === key))) {
      requestEpochs.delete(key);
    }
  }
  const maxEpochEntries = MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES * 2;
  while (requestEpochs.size > maxEpochEntries) {
    const oldestKey = requestEpochs.keys().next().value;
    if (oldestKey === undefined) break;
    requestEpochs.delete(oldestKey);
  }
}

function recordKnownSessionRepo(sessionId: string | null | undefined, repoKey: string): void {
  if (!sessionId || !repoKey) return;
  knownSessionRepoKeys.delete(sessionId);
  knownSessionRepoKeys.set(sessionId, repoKey);
  while (knownSessionRepoKeys.size > MAX_KNOWN_SESSION_REPO_ENTRIES) {
    const oldest = knownSessionRepoKeys.keys().next().value;
    if (oldest === undefined) break;
    knownSessionRepoKeys.delete(oldest);
  }
}

function writeCachedSnapshot(
  key: string,
  entry: CachedSnapshotEntry,
  owner: DataOwnerGeneration,
): void {
  snapshotCache.delete(key);
  snapshotCache.set(key, entry);
  pruneSnapshotCaches(owner, entry.fetchedAt);
}

function bumpCacheKeyEpoch(cacheKey: string): number {
  const next = (requestEpochs.get(cacheKey) ?? 0) + 1;
  requestEpochs.delete(cacheKey);
  requestEpochs.set(cacheKey, next);
  return next;
}

function readCachedSnapshot(cacheKey: string, owner = getDataOwnerGeneration()): CachedSnapshotEntry | null {
  if (!cacheKey.startsWith(makeOwnerPrefix(owner))) return null;
  const entry = snapshotCache.get(cacheKey);
  if (!entry) return null;
  if (
    Date.now() - entry.fetchedAt > SNAPSHOT_CACHE_STALE_RETENTION_MS &&
    ![...activeHookSubscribers].some((subscriber) => subscriber.cacheKey === cacheKey)
  ) {
    return null;
  }
  return entry;
}

function readFreshCachedSnapshot(
  cacheKey: string,
  now = Date.now(),
  owner = getDataOwnerGeneration(),
): CachedSnapshotEntry | null {
  if (!cacheKey.startsWith(makeOwnerPrefix(owner))) return null;
  const entry = snapshotCache.get(cacheKey);
  if (!entry) return null;
  if (now - entry.fetchedAt > SNAPSHOT_CACHE_TTL_MS) {
    return null;
  }
  return entry;
}

export function invalidateWorktreeStorageCache(baseRepo?: string): void {
  const owner = getDataOwnerGeneration();
  if (!baseRepo) {
    globalEpoch += 1;
    snapshotCache.clear();
    inFlightRequests.clear();
    requestEpochs.clear();
    emitStoreChange();
    return;
  }
  pruneSnapshotCaches(owner);
  const normalized = normalizeWorktreePathKey(baseRepo);
  const suffix = `:${normalized}`;
  const touchedKeys = new Set<string>([makeCacheKey(owner, baseRepo)]);
  for (const key of snapshotCache.keys()) {
    if (key.endsWith(suffix)) touchedKeys.add(key);
  }
  for (const key of inFlightRequests.keys()) {
    if (key.endsWith(suffix)) touchedKeys.add(key);
  }
  for (const key of requestEpochs.keys()) {
    if (key.endsWith(suffix)) touchedKeys.add(key);
  }
  for (const key of touchedKeys) {
    bumpCacheKeyEpoch(key);
    snapshotCache.delete(key);
    inFlightRequests.delete(key);
  }
  emitStoreChange();
}

export function seedWorktreeStorageSnapshotForTests(data: WorktreeCleanupCandidatesResponse): void {
  const owner = getDataOwnerGeneration();
  writeCachedSnapshot(makeCacheKey(owner, data.baseRepo), { data, fetchedAt: Date.now() }, owner);
  emitStoreChange();
}

export function resetWorktreeStorageCacheForTests(): void {
  globalEpoch += 1;
  if (sharedWorktreeChangedUnsubscribe) {
    sharedWorktreeChangedUnsubscribe();
    sharedWorktreeChangedUnsubscribe = null;
  }
  activeHookSubscribers.clear();
  snapshotCache.clear();
  inFlightRequests.clear();
  requestEpochs.clear();
  activeCleanActions.clear();
  knownSessionRepoKeys.clear();
  lastObservedOwnerPrefix = '';
  emitStoreChange();
}

export function getWorktreeStorageCacheStatsForTests(): {
  snapshotCount: number;
  epochCount: number;
  inFlightCount: number;
  subscriberCount: number;
} {
  return {
    snapshotCount: snapshotCache.size,
    epochCount: requestEpochs.size,
    inFlightCount: inFlightRequests.size,
    subscriberCount: activeHookSubscribers.size,
  };
}

function getActiveCleanActionForRepo(
  owner: DataOwnerGeneration,
  normalizedRepoKey: string,
): string | undefined {
  if (!normalizedRepoKey) return undefined;
  return activeCleanActions.get(makeCleanActionKey(owner, normalizedRepoKey));
}

async function fetchSnapshot(
  baseRepo: string,
  force: boolean,
  aliasRepo: string | null | undefined,
  refreshSizes: boolean,
  viewId: string,
  page?: WorktreeStoragePageRequest,
): Promise<WorktreeCleanupCandidatesResponse | null> {
  const api = window.electronAPI?.worktreeCleanupCandidates;
  if (typeof api !== 'function') return null;

  const owner = getDataOwnerGeneration();
  pruneSnapshotCaches(owner);
  const cacheKey = makeCacheKey(owner, baseRepo);
  const aliasKey = aliasRepo ? makeCacheKey(owner, aliasRepo) : null;
  const currentEpoch = requestEpochs.get(cacheKey) ?? 0;

  if (!force) {
    const cached = readFreshCachedSnapshot(cacheKey, Date.now(), owner);
    if (cached && !cached.invalidated) return cached.data;
  }
  const requestKey = `${cacheKey}\0${viewId}`;
  const pageKey = JSON.stringify({ refreshSizes, ...page });
  const existing = inFlightRequests.get(requestKey);
  if (existing?.epoch === currentEpoch && existing.page === pageKey) return existing.promise;
  const capturedGlobalEpoch = globalEpoch;
  const promise = readWorktreeCandidates(baseRepo, refreshSizes, snapshotCache.get(cacheKey)?.invalidated === true, false, viewId, page)
    .then((res) => {
      const current = inFlightRequests.get(requestKey);
      if (!isDataOwnerGenerationCurrent(owner) || !res || current?.promise !== promise
        || capturedGlobalEpoch !== globalEpoch || (requestEpochs.get(cacheKey) ?? 0) !== currentEpoch) {
        return null;
      }
      if (!page?.cursor) {
        const resolvedKey = makeCacheKey(owner, res.baseRepo);
        const entry: CachedSnapshotEntry = { data: res, fetchedAt: Date.now(), invalidated: current.invalidated };
        writeCachedSnapshot(cacheKey, entry, owner);
        if (resolvedKey !== cacheKey) writeCachedSnapshot(resolvedKey, entry, owner);
        if (aliasKey && aliasKey !== cacheKey && aliasKey !== resolvedKey) writeCachedSnapshot(aliasKey, entry, owner);
        emitStoreChange();
      }
      return res;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightRequests.get(requestKey)?.promise === promise) inFlightRequests.delete(requestKey);
      pruneSnapshotCaches(getDataOwnerGeneration());
    });
  inFlightRequests.set(requestKey, { promise, epoch: currentEpoch, cacheKey, page: pageKey });
  return promise;
}

function writeCandidateSize(cacheKey: string, directory: string, size: WorktreeCandidateSize): void {
  const current = snapshotCache.get(cacheKey)?.data;
  if (!current) return;
  const next = applyCandidateSize(current, directory, size);
  for (const [key, entry] of snapshotCache) {
    if (entry.data === current) snapshotCache.set(key, { ...entry, data: next });
  }
  emitStoreChange();
}

function markSnapshotStale(cacheKey: string): void {
  const entry = snapshotCache.get(cacheKey);
  if (entry) entry.invalidated = true;
  for (const inFlight of inFlightRequests.values()) {
    if (inFlight.cacheKey === cacheKey) inFlight.invalidated = true;
  }
}

function handleSharedWorktreeChanged(payload?: { sessionId?: string; baseRepo?: string }): void {
  const owner = getDataOwnerGeneration();
  pruneSnapshotCaches(owner);

  const payloadRepoKey =
    typeof payload?.baseRepo === 'string' && payload.baseRepo.trim()
      ? normalizeWorktreePathKey(payload.baseRepo)
      : null;
  const payloadSessionId =
    typeof payload?.sessionId === 'string' && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : null;
  const knownRepoForSession = payloadSessionId ? knownSessionRepoKeys.get(payloadSessionId) ?? null : null;

  const targetKeys = new Set<string>();
  for (const subscriber of activeHookSubscribers) {
    if (subscriber.isCurrentlyCleaning()) continue;
    const resolvedKey = subscriber.getResolvedRepoKey();
    if (payloadRepoKey && subscriber.repoKey !== payloadRepoKey && resolvedKey !== payloadRepoKey) {
      continue;
    }
    if (
      knownRepoForSession &&
      subscriber.repoKey !== knownRepoForSession &&
      resolvedKey !== knownRepoForSession
    ) {
      continue;
    }
    targetKeys.add(subscriber.cacheKey);
    if (resolvedKey) targetKeys.add(makeCacheKey(owner, resolvedKey));
  }
  for (const key of targetKeys) markSnapshotStale(key);
  if (targetKeys.size > 0) emitStoreChange();
}

function attachSharedWorktreeChangedListener(): void {
  if (sharedWorktreeChangedUnsubscribe || activeHookSubscribers.size === 0) return;
  const unsubscribe = window.electronAPI?.onWorktreeChanged?.((payload) => {
    handleSharedWorktreeChanged(payload);
  });
  if (typeof unsubscribe === 'function') {
    sharedWorktreeChangedUnsubscribe = unsubscribe;
  }
}

function detachSharedWorktreeChangedListenerIfUnused(): void {
  if (activeHookSubscribers.size > 0) return;
  if (sharedWorktreeChangedUnsubscribe) {
    sharedWorktreeChangedUnsubscribe();
    sharedWorktreeChangedUnsubscribe = null;
  }
}

const storageViews = new Map<string, Set<string>>();

export async function runWorktreeStorageCleanup<T>(params: {
  baseRepo: string;
  aliasRepo?: string | null;
  actionKey: string;
  task: () => Promise<T>;
}): Promise<T> {
  const { baseRepo, aliasRepo, actionKey, task } = params;
  const owner = getDataOwnerGeneration();
  pruneSnapshotCaches(owner);
  const repoKeys = Array.from(
    new Set(
      [baseRepo, aliasRepo]
        .filter((value): value is string => Boolean(value))
        .map((value) => normalizeWorktreePathKey(value)),
    ),
  );
  for (const repo of [baseRepo, aliasRepo]) {
    if (!repo) continue;
    const key = makeCacheKey(owner, repo);
    bumpCacheKeyEpoch(key);
    inFlightRequests.delete(key);
  }
  for (const key of repoKeys) {
    activeCleanActions.set(makeCleanActionKey(owner, key), actionKey);
  }
  emitStoreChange();

  try {
    return await task();
  } finally {
    try {
      const key = makeCacheKey(owner, baseRepo);
      const views = storageViews.get(key) ?? (aliasRepo ? storageViews.get(makeCacheKey(owner, aliasRepo)) : undefined);
      const viewId = views?.values().next().value;
      if (viewId && isDataOwnerGenerationCurrent(owner)) await fetchSnapshot(baseRepo, true, aliasRepo, false, viewId);
      else {
        snapshotCache.delete(key);
        if (aliasRepo) snapshotCache.delete(makeCacheKey(owner, aliasRepo));
      }
    } finally {
      for (const key of repoKeys) {
        const cleanKey = makeCleanActionKey(owner, key);
        if (activeCleanActions.get(cleanKey) === actionKey) {
          activeCleanActions.delete(cleanKey);
        }
      }
      emitStoreChange();
    }
  }
}

export function isWorktreeStorageCleaning(baseRepo: string | null): boolean {
  if (!baseRepo) return false;
  const owner = getDataOwnerGeneration();
  return getActiveCleanActionForRepo(owner, normalizeWorktreePathKey(baseRepo)) !== undefined;
}

export function useWorktreeStorageSnapshot(params: {
  baseRepo: string | null;
  sessionId?: string | null;
  currentPath?: string | null;
  enabled: boolean;
  isRunning: boolean;
  popoverOpen: boolean;
}) {
  const { baseRepo, sessionId = null, currentPath, enabled, isRunning, popoverOpen } = params;
  const activeRepo = enabled && baseRepo ? baseRepo : null;
  const owner = getDataOwnerGeneration();
  const cacheKey = activeRepo ? makeCacheKey(owner, activeRepo) : '';
  const repoKey = activeRepo ? normalizeWorktreePathKey(activeRepo) : '';

  useSyncExternalStore(subscribeStore, getStoreRevision, getStoreRevision);

  const cachedData = cacheKey ? (readCachedSnapshot(cacheKey, owner)?.data ?? null) : null;
  const isFresh = cacheKey ? readFreshCachedSnapshot(cacheKey, Date.now(), owner) !== null : false;
  const snapshotFetchedAt = cacheKey ? snapshotCache.get(cacheKey)?.fetchedAt : undefined;
  useEffect(() => {
    if (snapshotFetchedAt === undefined) return;
    const remaining = snapshotFetchedAt + SNAPSHOT_CACHE_TTL_MS - Date.now();
    if (remaining < 0) return;
    const timer = window.setTimeout(emitStoreChange, remaining + 1);
    return () => window.clearTimeout(timer);
  }, [cacheKey, snapshotFetchedAt]);
  const resolvedRepoKey = cachedData?.baseRepo ? normalizeWorktreePathKey(cachedData.baseRepo) : '';
  const activeCleanAction =
    getActiveCleanActionForRepo(owner, repoKey) ??
    getActiveCleanActionForRepo(owner, resolvedRepoKey) ??
    null;

  const [pendingState, setPendingState] = useState<{
    key: string;
    loading: boolean;
    refreshing: boolean;
  }>({ key: '', loading: false, refreshing: false });

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;
  const requestSeqRef = useRef(0);
  const resolvedRepoRef = useRef<string | null>(cachedData?.baseRepo ?? null);
  resolvedRepoRef.current = cachedData?.baseRepo ?? null;
  const mainBranchRef = useRef<string | null>(cachedData?.mainBranch ?? null);
  mainBranchRef.current = cachedData?.mainBranch ?? null;
  const visible = useWorktreeStorageVisibility();
  const [measuringSeq, setMeasuringSeq] = useState<number | null>(null);
  const demandRef = useRef<string | null>(null);
  const pageRef = useRef<string | undefined>(undefined);
  const [viewPage, setViewPage] = useState<{ id: string; data: WorktreeCleanupCandidatesResponse } | null>(null);
  useEffect(() => {
    if (activeCleanAction) {
      pageRef.current = undefined;
      setViewPage(null);
    }
  }, [activeCleanAction]);
  const [diskSpace, setDiskSpace] = useState<{ key: string; snapshot: WorktreeCleanupCandidatesResponse } | null>(null);

  useEffect(() => {
    if (!activeRepo || !cacheKey) return;
    let current = true;
    let request = 0;
    const load = () => {
      const revision = ++request;
      void readWorktreeCandidates(activeRepo, false, false, true).then(snapshot => {
        if (!current || revision !== request || !isDataOwnerGenerationCurrent(owner)) return;
        setDiskSpace(snapshot ? { key: cacheKey, snapshot } : null);
      }).catch(() => {});
    };
    load();
    window.addEventListener('focus', load);
    return () => { current = false; window.removeEventListener('focus', load); };
  }, [activeRepo, cacheKey]);

  const isCurrentlyCleaning = useCallback((): boolean => {
    const currentOwner = getDataOwnerGeneration();
    if (repoKey && getActiveCleanActionForRepo(currentOwner, repoKey)) return true;
    const resolved = resolvedRepoRef.current
      ? normalizeWorktreePathKey(resolvedRepoRef.current)
      : '';
    return Boolean(resolved && getActiveCleanActionForRepo(currentOwner, resolved));
  }, [repoKey]);

  useEffect(() => {
    if (!sessionId) return;
    const mappedRepoKey = resolvedRepoKey || repoKey;
    if (mappedRepoKey) {
      recordKnownSessionRepo(sessionId, mappedRepoKey);
    }
  }, [sessionId, repoKey, resolvedRepoKey]);

  const measureSizes = useCallback(async (viewId: string, seq: number, listing: WorktreeCleanupCandidatesResponse, refreshBefore?: number) => {
    setMeasuringSeq(seq);
    try {
      await measureCandidateSizes(listing.items, {
        viewId, refreshBefore,
        isLive: () => demandRef.current === viewId && requestSeqRef.current === seq && !isCurrentlyCleaning(),
        onSize: (directory, size) => {
          setViewPage(page => page?.id === viewId ? { ...page, data: applyCandidateSize(page.data, directory, size) } : page);
          writeCandidateSize(cacheKey, directory, size);
        },
      });
    } catch {
    } finally {
      setMeasuringSeq(current => current === seq ? null : current);
    }
  }, [cacheKey, isCurrentlyCleaning]);

  const refresh = useCallback(
    async (options?: { force?: boolean; refreshSizes?: boolean; nextCursor?: string }): Promise<WorktreeCleanupCandidatesResponse | null> => {
      if (!activeRepo || !cacheKey) return null;
      const viewId = demandRef.current;
      if (!viewId) {
        markSnapshotStale(cacheKey);
        emitStoreChange();
        return null;
      }
      const seq = ++requestSeqRef.current;
      const hasCached = readCachedSnapshot(cacheKey) !== null;
      setPendingState({ key: cacheKey, loading: !hasCached, refreshing: hasCached });
      const cursor = options?.nextCursor ?? pageRef.current;
      const forceRefresh = options?.refreshSizes === true && !options.nextCursor;
      const requestedAt = Date.now();
      const next = await fetchSnapshot(activeRepo, options?.force === true, undefined, forceRefresh, viewId, {
        cursor, ...(currentPath ? { currentPath } : {}), ...(forceRefresh ? { forceRefresh } : {}),
      });
      if (activeKeyRef.current === cacheKey && seq === requestSeqRef.current) {
        if (next) { pageRef.current = cursor; setViewPage(cursor ? { id: viewId, data: next } : null); }
        setPendingState({ key: cacheKey, loading: false, refreshing: false });
        if (next) void measureSizes(viewId, seq, next, forceRefresh ? requestedAt : undefined);
      }
      return next;
    },
    [activeRepo, cacheKey, currentPath, measureSizes],
  );

  useEffect(() => {
    pruneSnapshotCaches(owner);
    if (!activeRepo || !cacheKey || !popoverOpen || !visible) return;
    const viewId = crypto.randomUUID();
    demandRef.current = viewId;
    pageRef.current = undefined;
    const views = storageViews.get(cacheKey) ?? new Set<string>();
    views.add(viewId);
    storageViews.set(cacheKey, views);
    if (!isCurrentlyCleaning()) void refresh({ force: true });
    return () => {
      demandRef.current = null;
      views.delete(viewId);
      if (!views.size) storageViews.delete(cacheKey);
      requestSeqRef.current += 1;
      inFlightRequests.delete(`${cacheKey}\0${viewId}`);
      void readWorktreeCandidates(activeRepo, false, false, true, viewId).catch(() => {});
    };
  }, [activeRepo, cacheKey, popoverOpen, visible, isCurrentlyCleaning, refresh]);

  const previousRun = useRef({ cacheKey, isRunning });
  useEffect(() => {
    const previous = previousRun.current;
    previousRun.current = { cacheKey, isRunning };
    if (!cacheKey || previous.cacheKey !== cacheKey || !previous.isRunning || isRunning) return;
    markSnapshotStale(cacheKey);
    emitStoreChange();
  }, [cacheKey, isRunning]);

  useEffect(() => {
    if (!activeRepo || !cacheKey || !repoKey) return;
    const subscriber: ActiveHookSubscriber = {
      cacheKey,
      repoKey,
      getResolvedRepoKey: () =>
        resolvedRepoRef.current ? normalizeWorktreePathKey(resolvedRepoRef.current) : '',
      isCurrentlyCleaning,
    };
    activeHookSubscribers.add(subscriber);
    attachSharedWorktreeChangedListener();
    return () => {
      activeHookSubscribers.delete(subscriber);
      detachSharedWorktreeChangedListenerIfUnused();
    };
  }, [activeRepo, cacheKey, repoKey, isCurrentlyCleaning]);

  useEffect(() => {
    if (!activeRepo) return;
    const unsubscribe = window.electronAPI?.gitContext?.onChanged?.((snapshot) => {
      if (!snapshot?.workdir || isCurrentlyCleaning()) return;
      const changedKey = normalizeWorktreePathKey(snapshot.workdir);
      const currentResolvedKey = resolvedRepoRef.current
        ? normalizeWorktreePathKey(resolvedRepoRef.current)
        : '';
      if (changedKey !== repoKey && changedKey !== currentResolvedKey) return;
      const nextBranch =
        snapshot.head?.kind === 'branch' ? snapshot.head.branch?.trim() || null : null;
      if (nextBranch === mainBranchRef.current) return;
      markSnapshotStale(cacheKey);
      if (currentResolvedKey) markSnapshotStale(makeCacheKey(getDataOwnerGeneration(), currentResolvedKey));
      emitStoreChange();
    });
    return () => {
      unsubscribe?.();
    };
  }, [activeRepo, cacheKey, repoKey, isCurrentlyCleaning]);

  const isInitialLoading =
    Boolean(activeRepo && popoverOpen && visible) &&
    cachedData === null &&
    (pendingState.key !== cacheKey || pendingState.loading);
  const isRefreshing =
    Boolean(activeRepo) &&
    pendingState.key === cacheKey &&
    pendingState.refreshing &&
    activeCleanAction === null;
  const isStale =
    Boolean(activeRepo) &&
    cachedData !== null &&
    (snapshotCache.get(cacheKey)?.invalidated === true || !isFresh);

  const volume = diskSpace && diskSpace.key === cacheKey ? diskSpace.snapshot : null;
  const displayed = popoverOpen && viewPage && viewPage.id === demandRef.current ? viewPage.data : cachedData;
  const data = useMemo(() => activeRepo ? {
    ...(displayed ?? { baseRepo: activeRepo, items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: volume?.isMacOs ?? false }),
    ...(volume?.diskTotalBytes !== undefined && volume.diskFreeBytes !== undefined
      ? { diskFreeBytes: volume.diskFreeBytes, diskTotalBytes: volume.diskTotalBytes } : {}),
    ...(volume?.mainBranch && volume.defaultBranch
      ? { mainBranch: volume.mainBranch, defaultBranch: volume.defaultBranch } : {}),
  } : null, [activeRepo, displayed, volume]);
  return { data, hasLiveBranchState: Boolean(volume?.mainBranch && volume.defaultBranch), hasSnapshot: cachedData !== null, isInitialLoading, isRefreshing, isMeasuring: popoverOpen && measuringSeq !== null, isStale, activeCleanAction, refresh };
}
