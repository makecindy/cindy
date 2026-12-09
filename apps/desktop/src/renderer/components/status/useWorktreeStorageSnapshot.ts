import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { WorktreeCleanupCandidatesResponse } from '../../../shared/worktreeWorkspaceClutter';
import { normalizeWorktreePathKey } from './worktreeStorageModel';

const SNAPSHOT_CACHE_TTL_MS = 45_000;
const DEFERRED_COLD_LOAD_MS = 150;

interface CachedSnapshotEntry {
  data: WorktreeCleanupCandidatesResponse;
  fetchedAt: number;
}

const snapshotCache = new Map<string, CachedSnapshotEntry>();
const inFlightRequests = new Map<string, Promise<WorktreeCleanupCandidatesResponse | null>>();
const requestEpochs = new Map<string, number>();
const activeCleanActions = new Map<string, string>();
const storeListeners = new Set<() => void>();
let globalEpoch = 0;
let storeRevision = 0;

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

function makeCacheKey(owner: DataOwnerGeneration, baseRepo: string): string {
  return `${owner.dataOwnerId ?? ''}:${owner.generation}:${normalizeWorktreePathKey(baseRepo)}`;
}

function bumpCacheKeyEpoch(cacheKey: string): number {
  const next = (requestEpochs.get(cacheKey) ?? 0) + 1;
  requestEpochs.set(cacheKey, next);
  return next;
}

export function invalidateWorktreeStorageCache(baseRepo?: string): void {
  if (!baseRepo) {
    globalEpoch += 1;
    snapshotCache.clear();
    inFlightRequests.clear();
    requestEpochs.clear();
    emitStoreChange();
    return;
  }
  const normalized = normalizeWorktreePathKey(baseRepo);
  const suffix = `:${normalized}`;
  const touchedKeys = new Set<string>([makeCacheKey(getDataOwnerGeneration(), baseRepo)]);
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

export function resetWorktreeStorageCacheForTests(): void {
  globalEpoch += 1;
  snapshotCache.clear();
  inFlightRequests.clear();
  requestEpochs.clear();
  activeCleanActions.clear();
  emitStoreChange();
}

function readCachedSnapshot(cacheKey: string): CachedSnapshotEntry | null {
  return snapshotCache.get(cacheKey) ?? null;
}

function readFreshCachedSnapshot(cacheKey: string, now = Date.now()): CachedSnapshotEntry | null {
  const entry = snapshotCache.get(cacheKey);
  if (!entry) return null;
  if (now - entry.fetchedAt > SNAPSHOT_CACHE_TTL_MS) {
    return null;
  }
  return entry;
}

async function fetchSnapshot(
  baseRepo: string,
  force: boolean,
  aliasRepo?: string | null,
): Promise<WorktreeCleanupCandidatesResponse | null> {
  const api = window.electronAPI?.worktreeCleanupCandidates;
  if (typeof api !== 'function') return null;

  const owner = getDataOwnerGeneration();
  const cacheKey = makeCacheKey(owner, baseRepo);
  const aliasKey = aliasRepo ? makeCacheKey(owner, aliasRepo) : null;

  if (!force) {
    const cached = readFreshCachedSnapshot(cacheKey);
    if (cached) return cached.data;
    const existing = inFlightRequests.get(cacheKey);
    if (existing) return existing;
  } else {
    bumpCacheKeyEpoch(cacheKey);
    inFlightRequests.delete(cacheKey);
    if (aliasKey && aliasKey !== cacheKey) {
      bumpCacheKeyEpoch(aliasKey);
      inFlightRequests.delete(aliasKey);
    }
  }

  const capturedGlobalEpoch = globalEpoch;
  const capturedEpoch = requestEpochs.get(cacheKey) ?? 0;

  const promise = api({ baseRepo })
    .then((res) => {
      if (
        !isDataOwnerGenerationCurrent(owner) ||
        !res ||
        capturedGlobalEpoch !== globalEpoch ||
        (requestEpochs.get(cacheKey) ?? 0) !== capturedEpoch
      ) {
        return null;
      }
      const resolvedKey = makeCacheKey(owner, res.baseRepo);
      const entry: CachedSnapshotEntry = { data: res, fetchedAt: Date.now() };
      snapshotCache.set(cacheKey, entry);
      if (resolvedKey !== cacheKey) snapshotCache.set(resolvedKey, entry);
      if (aliasKey && aliasKey !== cacheKey && aliasKey !== resolvedKey) {
        snapshotCache.set(aliasKey, entry);
      }
      emitStoreChange();
      return res;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightRequests.get(cacheKey) === promise) {
        inFlightRequests.delete(cacheKey);
      }
    });

  inFlightRequests.set(cacheKey, promise);
  return promise;
}

export async function runWorktreeStorageCleanup<T>(params: {
  baseRepo: string;
  aliasRepo?: string | null;
  actionKey: string;
  task: () => Promise<T>;
}): Promise<T> {
  const { baseRepo, aliasRepo, actionKey, task } = params;
  const owner = getDataOwnerGeneration();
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
    activeCleanActions.set(key, actionKey);
  }
  emitStoreChange();

  try {
    return await task();
  } finally {
    try {
      await fetchSnapshot(baseRepo, true, aliasRepo);
    } finally {
      for (const key of repoKeys) {
        if (activeCleanActions.get(key) === actionKey) {
          activeCleanActions.delete(key);
        }
      }
      emitStoreChange();
    }
  }
}

export function isWorktreeStorageCleaning(baseRepo: string | null): boolean {
  if (!baseRepo) return false;
  return activeCleanActions.has(normalizeWorktreePathKey(baseRepo));
}

export function useWorktreeStorageSnapshot(params: {
  baseRepo: string | null;
  sessionId?: string | null;
  enabled: boolean;
  isRunning: boolean;
  popoverOpen: boolean;
}) {
  const { baseRepo, sessionId = null, enabled, isRunning, popoverOpen } = params;
  const activeRepo = enabled && baseRepo ? baseRepo : null;
  const owner = getDataOwnerGeneration();
  const cacheKey = activeRepo ? makeCacheKey(owner, activeRepo) : '';
  const repoKey = activeRepo ? normalizeWorktreePathKey(activeRepo) : '';

  useSyncExternalStore(subscribeStore, getStoreRevision, getStoreRevision);

  const cachedData = cacheKey ? (readCachedSnapshot(cacheKey)?.data ?? null) : null;
  const isFresh = cacheKey ? readFreshCachedSnapshot(cacheKey) !== null : false;
  const resolvedRepoKey = cachedData?.baseRepo ? normalizeWorktreePathKey(cachedData.baseRepo) : '';
  const activeCleanAction =
    (repoKey ? activeCleanActions.get(repoKey) : undefined) ??
    (resolvedRepoKey ? activeCleanActions.get(resolvedRepoKey) : undefined) ??
    null;

  const [pendingState, setPendingState] = useState<{
    key: string;
    loading: boolean;
    refreshing: boolean;
    staleRefreshing: boolean;
  }>(() => ({
    key: cacheKey,
    loading: Boolean(cacheKey) && cachedData === null,
    refreshing: false,
    staleRefreshing: Boolean(cacheKey) && cachedData !== null && !isFresh,
  }));

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;
  const resolvedRepoRef = useRef<string | null>(cachedData?.baseRepo ?? null);
  resolvedRepoRef.current = cachedData?.baseRepo ?? null;
  const mainBranchRef = useRef<string | null>(cachedData?.mainBranch?.trim() || null);
  mainBranchRef.current = cachedData?.mainBranch?.trim() || null;
  const requestSeqRef = useRef(0);
  const wasRunningRef = useRef({
    repo: activeRepo,
    sessionId,
    running: isRunning,
  });
  const wasOpenRef = useRef(popoverOpen);

  const isCurrentlyCleaning = useCallback(
    () =>
      isWorktreeStorageCleaning(activeRepo) ||
      isWorktreeStorageCleaning(resolvedRepoRef.current),
    [activeRepo],
  );

  const refresh = useCallback(
    async (options?: { force?: boolean }) => {
      if (!activeRepo || !cacheKey) return null;
      const force = options?.force === true;
      const seq = ++requestSeqRef.current;
      const requestKey = cacheKey;
      const hasCached = readCachedSnapshot(requestKey) !== null;
      if (force && hasCached) {
        setPendingState((prev) => ({
          key: requestKey,
          loading: false,
          refreshing: true,
          staleRefreshing: prev.key === requestKey ? prev.staleRefreshing : false,
        }));
      }
      const next = await fetchSnapshot(activeRepo, force);
      if (activeKeyRef.current !== requestKey || seq !== requestSeqRef.current) return next;
      setPendingState({
        key: requestKey,
        loading: false,
        refreshing: false,
        staleRefreshing: false,
      });
      return next;
    },
    [activeRepo, cacheKey],
  );

  useEffect(() => {
    if (!activeRepo || !cacheKey) {
      setPendingState({ key: '', loading: false, refreshing: false, staleRefreshing: false });
      return;
    }
    if (readFreshCachedSnapshot(cacheKey)) {
      setPendingState({ key: cacheKey, loading: false, refreshing: false, staleRefreshing: false });
      return;
    }
    const hasStale = readCachedSnapshot(cacheKey) !== null;
    setPendingState({
      key: cacheKey,
      loading: !hasStale,
      refreshing: false,
      staleRefreshing: hasStale,
    });
    const timer = window.setTimeout(() => {
      if (isCurrentlyCleaning()) return;
      void refresh({ force: false });
    }, DEFERRED_COLD_LOAD_MS);
    return () => {
      window.clearTimeout(timer);
      requestSeqRef.current += 1;
    };
  }, [activeRepo, cacheKey, isCurrentlyCleaning, refresh]);

  useEffect(() => {
    const prev = wasRunningRef.current;
    wasRunningRef.current = {
      repo: activeRepo,
      sessionId,
      running: isRunning,
    };
    if (
      prev.running &&
      !isRunning &&
      activeRepo &&
      prev.repo === activeRepo &&
      prev.sessionId === sessionId &&
      !isCurrentlyCleaning()
    ) {
      void refresh({ force: true });
    }
  }, [isRunning, activeRepo, sessionId, isCurrentlyCleaning, refresh]);

  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = popoverOpen;
    if (!prevOpen && popoverOpen && activeRepo && !isCurrentlyCleaning()) {
      void refresh({ force: true });
    }
  }, [popoverOpen, activeRepo, isCurrentlyCleaning, refresh]);

  useEffect(() => {
    if (!activeRepo) return;
    const unsubscribe = window.electronAPI?.onWorktreeChanged?.(() => {
      if (isCurrentlyCleaning()) return;
      void refresh({ force: true });
    });
    return () => {
      unsubscribe?.();
    };
  }, [activeRepo, isCurrentlyCleaning, refresh]);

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
      void refresh({ force: true });
    });
    return () => {
      unsubscribe?.();
    };
  }, [activeRepo, repoKey, isCurrentlyCleaning, refresh]);

  useEffect(() => {
    if (!activeRepo || !popoverOpen) return;
    const onFocus = () => {
      if (isCurrentlyCleaning()) return;
      void refresh({ force: true });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [activeRepo, popoverOpen, isCurrentlyCleaning, refresh]);

  const isInitialLoading =
    Boolean(activeRepo) &&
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
    !isFresh &&
    (pendingState.key !== cacheKey || pendingState.staleRefreshing);

  return { data: cachedData, isInitialLoading, isRefreshing, isStale, activeCleanAction, refresh };
}
