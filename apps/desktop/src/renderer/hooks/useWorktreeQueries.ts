import { useCallback, useEffect, useRef, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { createLogger } from '@/lib/logger';
import { onRepositoryTrusted, repositoryTrustGeneration } from '@/lib/repositoryTrust';

const log = createLogger('UseWorktreeQueries');
const detectCwdCache = createOwnerScopedLruCache<string, DetectCwdResp>(128);
const branchesCache = createOwnerScopedLruCache<string, ListBranchesResp>(128);
const sparseProfilesCache = createOwnerScopedLruCache<string, ListSparseProfilesResp>(128);

import type {
  DetectCwdResp,
  ListBranchesResp,
  ListSparseProfilesResp,
  SuggestNameResp,
  WorktreeSparseProfileOption,
} from '@/lib/worktree.types';

export function invokeDetectCwd(cwd: string, deviceId?: string | null): Promise<DetectCwdResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:detect-cwd', [
      { cwd },
    ]) as Promise<DetectCwdResp>;
  }
  return window.electronAPI.worktreeDetectCwd({ cwd });
}

export function invokeListBranches(baseRepo: string, deviceId?: string | null): Promise<ListBranchesResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:list-branches', [
      { baseRepo },
    ]) as Promise<ListBranchesResp>;
  }
  return window.electronAPI.worktreeListBranches({ baseRepo });
}

function invokeSuggestName(baseRepo: string, deviceId?: string | null): Promise<SuggestNameResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:suggest-name', [
      { baseRepo },
    ]) as Promise<SuggestNameResp>;
  }
  return window.electronAPI.worktreeSuggestName({ baseRepo });
}

function normalizeSparseProfilesResponse(raw: unknown): ListSparseProfilesResp {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { profiles: [] };
  }
  const obj = raw as { profiles?: unknown; defaultProfile?: unknown };
  if (!Array.isArray(obj.profiles)) {
    return { profiles: [] };
  }
  const profiles: WorktreeSparseProfileOption[] = [];
  for (const item of obj.profiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const pathCount = typeof entry.pathCount === 'number' && Number.isFinite(entry.pathCount)
      ? entry.pathCount
      : 0;
    profiles.push({
      id: entry.id,
      ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label } : {}),
      ...(typeof entry.summary === 'string' && entry.summary.trim() ? { summary: entry.summary } : {}),
      pathCount,
    });
  }
  const defaultProfile = typeof obj.defaultProfile === 'string' && profiles.some((p) => p.id === obj.defaultProfile)
    ? obj.defaultProfile
    : undefined;
  return {
    profiles,
    ...(defaultProfile ? { defaultProfile } : {}),
  };
}

export async function invokeListSparseProfiles(
  baseRepo: string,
  deviceId?: string | null,
): Promise<ListSparseProfilesResp> {
  if (deviceId) {
    const raw = await window.electronAPI.deviceLink.invoke(deviceId, 'worktree:list-sparse-profiles', [
      { baseRepo },
    ]);
    return normalizeSparseProfilesResponse(raw);
  }
  const fn = window.electronAPI?.worktreeListSparseProfiles;
  if (typeof fn !== 'function') return { profiles: [] };
  return normalizeSparseProfilesResponse(await fn({ baseRepo }));
}

export interface DetectCwdState {
  data: DetectCwdResp | null;
  loading: boolean;
  failed: boolean;
}

export interface DetectCwdTarget {
  cwd: string;
  deviceLinkDeviceId: string | null;
  refreshEpoch?: number;
  retryTick?: number;
}

export interface DetectCwdSnapshot extends DetectCwdState {
  target: DetectCwdTarget | null;
}

const DETECT_CWD_RETRY_DELAYS_MS = [1_500, 4_000] as const;

function detectCwdTargetKey(target: DetectCwdTarget): string {
  return `${target.deviceLinkDeviceId ?? ''}\0${target.refreshEpoch ?? 0}\0${target.retryTick ?? 0}\0${target.cwd}`;
}

export function detectCwdStateForTarget(
  snapshot: DetectCwdSnapshot,
  target: DetectCwdTarget | null,
): DetectCwdState {
  if (!target) return { data: null, loading: false, failed: false };
  if (
    !snapshot.target
    || snapshot.target.cwd !== target.cwd
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
    || snapshot.target.refreshEpoch !== target.refreshEpoch
    || (snapshot.target.retryTick ?? 0) !== (target.retryTick ?? 0)
  ) {
    return { data: null, loading: true, failed: false };
  }
  return { data: snapshot.data, loading: snapshot.loading, failed: snapshot.failed };
}

export function useDetectCwd(
  cwd: string | null | undefined,
  deviceLinkDeviceId?: string | null,
  refreshEpoch = 0,
): DetectCwdState & { retry: () => void; resolve: () => Promise<DetectCwdResp | null> } {
  const [retryTick, setRetryTick] = useState(0);
  const target: DetectCwdTarget | null = cwd
    ? { cwd, deviceLinkDeviceId: deviceLinkDeviceId ?? null, refreshEpoch, retryTick }
    : null;
  const cacheKey = cwd ? JSON.stringify([deviceLinkDeviceId ?? null, cwd]) : null;
  const cachedData = cacheKey ? detectCwdCache.get(cacheKey, getDataOwnerGeneration()) ?? null : null;
  const [snapshot, setSnapshot] = useState<DetectCwdSnapshot>(() => (
    target && cachedData
      ? { target, data: cachedData, loading: false, failed: false }
      : { target: null, data: null, loading: false, failed: false }
  ));
  const targetRef = useRef<DetectCwdTarget | null>(target);
  targetRef.current = target;
  const snapshotRef = useRef<DetectCwdSnapshot>(snapshot);
  snapshotRef.current = snapshot;
  const mountedRef = useRef(true);
  const windowHiddenRef = useRef(false);
  const inFlightRef = useRef<{ key: string; promise: Promise<DetectCwdResp | null> } | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const visibilityCleanupRef = useRef<(() => void) | null>(null);
  const deferredRetryRef = useRef<(() => void) | null>(null);

  const clearPendingRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    deferredRetryRef.current = null;
    visibilityCleanupRef.current?.();
    visibilityCleanupRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const offWindowHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      windowHiddenRef.current = hidden;
      if (!hidden && deferredRetryRef.current) {
        const resume = deferredRetryRef.current;
        deferredRetryRef.current = null;
        resume();
      }
    });
    return () => {
      mountedRef.current = false;
      offWindowHidden?.();
      clearPendingRetry();
      inFlightRef.current = null;
    };
  }, [clearPendingRetry]);

  const runProbe = useCallback(
    (requestTarget: DetectCwdTarget, autoRetryAttempt?: number): Promise<DetectCwdResp | null> => {
      const key = detectCwdTargetKey(requestTarget);
      if (inFlightRef.current && inFlightRef.current.key === key) {
        return inFlightRef.current.promise;
      }
      clearPendingRetry();
      const probeCacheKey = JSON.stringify([requestTarget.deviceLinkDeviceId, requestTarget.cwd]);
      const owner = getDataOwnerGeneration();
      const trustGeneration = repositoryTrustGeneration();
      const warm = detectCwdCache.get(probeCacheKey, owner) ?? null;
      if (mountedRef.current) {
        setSnapshot({ target: requestTarget, data: warm, loading: warm === null, failed: false });
      }
      const promise = invokeDetectCwd(requestTarget.cwd, requestTarget.deviceLinkDeviceId)
        .then((data) => {
          if (inFlightRef.current?.promise === promise) {
            inFlightRef.current = null;
          }
          if (!isDataOwnerGenerationCurrent(owner)) return null;
          if (requestTarget.deviceLinkDeviceId || trustGeneration === repositoryTrustGeneration()) {
            detectCwdCache.set(probeCacheKey, data, owner);
          }
          const active = targetRef.current;
          if (mountedRef.current && active && detectCwdTargetKey(active) === key) {
            setSnapshot({ target: active, data, loading: false, failed: false });
          }
          return data;
        })
        .catch((err: unknown) => {
          if (inFlightRef.current?.promise === promise) {
            inFlightRef.current = null;
          }
          log.warn('[useDetectCwd] failed:', err);
          if (!isDataOwnerGenerationCurrent(owner)) return null;
          const active = targetRef.current;
          if (mountedRef.current && active && detectCwdTargetKey(active) === key) {
            setSnapshot({ target: active, data: warm, loading: false, failed: warm === null });
            if (
              autoRetryAttempt !== undefined &&
              autoRetryAttempt < DETECT_CWD_RETRY_DELAYS_MS.length
            ) {
              const delayMs = DETECT_CWD_RETRY_DELAYS_MS[autoRetryAttempt];
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null;
                const current = targetRef.current;
                if (!mountedRef.current || !current || detectCwdTargetKey(current) !== key) return;
                const isHidden =
                  windowHiddenRef.current ||
                  (typeof document !== 'undefined' && document.visibilityState === 'hidden');
                if (isHidden) {
                  const resumeWhenVisible = () => {
                    if (
                      windowHiddenRef.current ||
                      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                    ) {
                      return;
                    }
                    deferredRetryRef.current = null;
                    visibilityCleanupRef.current?.();
                    visibilityCleanupRef.current = null;
                    const visibleTarget = targetRef.current;
                    if (!mountedRef.current || !visibleTarget || detectCwdTargetKey(visibleTarget) !== key) {
                      return;
                    }
                    void runProbe(visibleTarget, autoRetryAttempt + 1);
                  };
                  deferredRetryRef.current = resumeWhenVisible;
                  if (typeof document !== 'undefined') {
                    document.addEventListener('visibilitychange', resumeWhenVisible);
                    visibilityCleanupRef.current = () => {
                      document.removeEventListener('visibilitychange', resumeWhenVisible);
                    };
                  }
                  return;
                }
                void runProbe(current, autoRetryAttempt + 1);
              }, delayMs);
            }
          }
          return null;
        });
      inFlightRef.current = { key, promise };
      return promise;
    },
    [clearPendingRetry],
  );

  useEffect(() => {
    if (!cwd) {
      clearPendingRetry();
      inFlightRef.current = null;
      setSnapshot({ target: null, data: null, loading: false, failed: false });
      return;
    }
    const owner = getDataOwnerGeneration();
    const requestTarget: DetectCwdTarget = {
      cwd,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
      refreshEpoch,
      retryTick,
    };
    const effectKey = detectCwdTargetKey(requestTarget);
    void runProbe(requestTarget, 0);
    return () => {
      clearPendingRetry();
      if (inFlightRef.current?.key === effectKey) {
        inFlightRef.current = null;
      }
    };
  }, [cwd, deviceLinkDeviceId, refreshEpoch, retryTick, clearPendingRetry, runProbe]);

  const retry = useCallback(() => {
    setRetryTick((current) => current + 1);
  }, []);
  useEffect(() => (deviceLinkDeviceId ? undefined : onRepositoryTrusted(retry)), [deviceLinkDeviceId, retry]);

  const resolve = useCallback((): Promise<DetectCwdResp | null> => {
    const active = targetRef.current;
    if (!active) return Promise.resolve(null);
    const key = detectCwdTargetKey(active);
    if (inFlightRef.current && inFlightRef.current.key === key) {
      return inFlightRef.current.promise;
    }
    const currentSnapshot = snapshotRef.current;
    if (
      currentSnapshot.target &&
      detectCwdTargetKey(currentSnapshot.target) === key &&
      !currentSnapshot.loading &&
      currentSnapshot.data !== null
    ) {
      return Promise.resolve(currentSnapshot.data);
    }
    return runProbe(active);
  }, [runProbe]);

  const resolved = detectCwdStateForTarget(snapshot, target);
  const state: DetectCwdState = resolved.loading && cachedData
    ? { data: cachedData, loading: false, failed: false }
    : resolved;
  return {
    ...state,
    retry,
    resolve,
  };
}

interface BranchesState {
  remoteDefaultBranch?: string;
  branches: string[];
  current: string | null;
  loading: boolean;
  failed: boolean;
  refetch: () => void;
}

export interface BranchesTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface BranchesSnapshot extends Omit<BranchesState, 'refetch'> {
  target: BranchesTarget | null;
}

export function branchesStateForTarget(
  snapshot: BranchesSnapshot,
  target: BranchesTarget | null,
): Omit<BranchesState, 'refetch'> {
  if (!target) {
    return { branches: [], current: null, loading: false, failed: false };
  }
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { branches: [], current: null, loading: true, failed: false };
  }
  const { branches, current, loading, failed, remoteDefaultBranch } = snapshot;
  return { branches, current, loading, failed, remoteDefaultBranch };
}

export function useBranches(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): BranchesState {
  const target: BranchesTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;
  const cacheKey = baseRepo ? JSON.stringify([deviceLinkDeviceId ?? null, baseRepo]) : null;
  const ownerForCache = getDataOwnerGeneration();
  const cachedRes = cacheKey ? branchesCache.get(cacheKey, ownerForCache) ?? null : null;
  const [snapshot, setSnapshot] = useState<BranchesSnapshot>(() => (
    target && cachedRes
      ? {
          target,
          remoteDefaultBranch: cachedRes.remoteDefaultBranch,
          branches: cachedRes.branches ?? [],
          current: cachedRes.current ?? null,
          loading: false,
          failed: false,
        }
      : {
          target: null,
          branches: [],
          current: null,
          loading: false,
          failed: false,
        }
  ));
  const [tick, setTick] = useState(0);

  const refetch = useCallback(() => {
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!baseRepo || !cacheKey) {
      setSnapshot({
        target: null,
        branches: [],
        current: null,
        loading: false,
        failed: false,
      });
      return;
    }
    const owner = getDataOwnerGeneration();
    const requestTarget: BranchesTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    const isSameTarget = (prev: BranchesSnapshot) =>
      prev.target?.baseRepo === requestTarget.baseRepo &&
      prev.target?.deviceLinkDeviceId === requestTarget.deviceLinkDeviceId;
    const warm = branchesCache.get(cacheKey, owner) ?? null;
    let cancelled = false;
    setSnapshot((prev) => {
      if (isSameTarget(prev) && !prev.failed && !prev.loading) {
        return prev;
      }
      if (warm) {
        return {
          target: requestTarget,
          remoteDefaultBranch: warm.remoteDefaultBranch,
          branches: warm.branches ?? [],
          current: warm.current ?? null,
          loading: false,
          failed: false,
        };
      }
      return {
        target: requestTarget,
        branches: [],
        current: null,
        loading: true,
        failed: false,
      };
    });
    invokeListBranches(baseRepo, deviceLinkDeviceId)
      .then((res: ListBranchesResp) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        branchesCache.set(cacheKey, res, owner);
        setSnapshot({
          target: requestTarget,
          remoteDefaultBranch: res.remoteDefaultBranch,
          branches: res.branches ?? [],
          current: res.current ?? null,
          loading: false,
          failed: false,
        });
      })
      .catch((err: unknown) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        log.warn('[useBranches] failed:', err);
        setSnapshot((prev) => {
          if (isSameTarget(prev) && !prev.failed && !prev.loading) {
            return prev.branches.length || prev.remoteDefaultBranch ? prev : { ...prev, failed: true };
          }
          return {
            target: requestTarget,
            branches: [],
            current: null,
            loading: false,
            failed: true,
          };
        });
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick, cacheKey]);

  const resolved = branchesStateForTarget(snapshot, target);
  if (resolved.loading && cachedRes) {
    return {
      remoteDefaultBranch: cachedRes.remoteDefaultBranch,
      branches: cachedRes.branches ?? [],
      current: cachedRes.current ?? null,
      loading: false,
      failed: false,
      refetch,
    };
  }
  return { ...resolved, refetch };
}

interface SuggestNameState {
  name: string;
  loading: boolean;
  regenerate: () => void;
}

export interface SuggestNameTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface SuggestNameSnapshot extends Omit<SuggestNameState, 'regenerate'> {
  target: SuggestNameTarget | null;
}

export function suggestNameStateForTarget(
  snapshot: SuggestNameSnapshot,
  target: SuggestNameTarget | null,
): Omit<SuggestNameState, 'regenerate'> {
  if (!target) return { name: '', loading: false };
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { name: '', loading: true };
  }
  return { name: snapshot.name, loading: snapshot.loading };
}

export function useSuggestName(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): SuggestNameState {
  const [snapshot, setSnapshot] = useState<SuggestNameSnapshot>({
    target: null,
    name: '',
    loading: false,
  });
  const [tick, setTick] = useState(0);
  const target: SuggestNameTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;

  const regenerate = useCallback(() => {
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!baseRepo) {
      setSnapshot({ target: null, name: '', loading: false });
      return;
    }
    const requestTarget: SuggestNameTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    let cancelled = false;
    setSnapshot({ target: requestTarget, name: '', loading: true });
    invokeSuggestName(baseRepo, deviceLinkDeviceId)
      .then((res: SuggestNameResp) => {
        if (cancelled) return;
        setSnapshot({
          target: requestTarget,
          name: res.name ?? '',
          loading: false,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        log.warn('[useSuggestName] failed:', err);
        setSnapshot({ target: requestTarget, name: '', loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick]);

  return { ...suggestNameStateForTarget(snapshot, target), regenerate };
}

export interface SparseProfilesState {
  profiles: WorktreeSparseProfileOption[];
  defaultProfile?: string;
  loading: boolean;
  failed: boolean;
}

export interface SparseProfilesTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface SparseProfilesSnapshot extends SparseProfilesState {
  target: SparseProfilesTarget | null;
}

export function sparseProfilesStateForTarget(
  snapshot: SparseProfilesSnapshot,
  target: SparseProfilesTarget | null,
): SparseProfilesState {
  if (!target) return { profiles: [], loading: false, failed: false };
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { profiles: [], loading: true, failed: false };
  }
  return {
    profiles: snapshot.profiles,
    ...(snapshot.defaultProfile ? { defaultProfile: snapshot.defaultProfile } : {}),
    loading: snapshot.loading,
    failed: snapshot.failed,
  };
}

export function isUnsupportedSparseProfilesChannel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED|unsupported channel|legacy peer/i.test(message);
}

export function useSparseProfiles(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): SparseProfilesState & { retry: () => void } {
  const [tick, setTick] = useState(0);
  const target: SparseProfilesTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;
  const cacheKey = baseRepo ? JSON.stringify([deviceLinkDeviceId ?? null, baseRepo]) : null;
  const ownerForCache = getDataOwnerGeneration();
  const cachedRes = cacheKey ? sparseProfilesCache.get(cacheKey, ownerForCache) ?? null : null;
  const [snapshot, setSnapshot] = useState<SparseProfilesSnapshot>(() => (
    target && cachedRes
      ? {
          target,
          profiles: cachedRes.profiles,
          ...(cachedRes.defaultProfile ? { defaultProfile: cachedRes.defaultProfile } : {}),
          loading: false,
          failed: false,
        }
      : {
          target: null,
          profiles: [],
          loading: false,
          failed: false,
        }
  ));

  useEffect(() => {
    if (!baseRepo || !cacheKey) {
      setSnapshot({ target: null, profiles: [], loading: false, failed: false });
      return;
    }
    const owner = getDataOwnerGeneration();
    const requestTarget: SparseProfilesTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    const warm = sparseProfilesCache.get(cacheKey, owner) ?? null;
    let cancelled = false;
    setSnapshot(
      warm
        ? {
            target: requestTarget,
            profiles: warm.profiles,
            ...(warm.defaultProfile ? { defaultProfile: warm.defaultProfile } : {}),
            loading: false,
            failed: false,
          }
        : { target: requestTarget, profiles: [], loading: true, failed: false },
    );
    invokeListSparseProfiles(baseRepo, deviceLinkDeviceId)
      .then((res) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        sparseProfilesCache.set(cacheKey, res, owner);
        setSnapshot({
          target: requestTarget,
          profiles: res.profiles,
          ...(res.defaultProfile ? { defaultProfile: res.defaultProfile } : {}),
          loading: false,
          failed: false,
        });
      })
      .catch((error: unknown) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        log.warn('[useSparseProfiles] failed:', error);
        setSnapshot((prev) => ({
          target: requestTarget,
          profiles: prev.target?.baseRepo === baseRepo && prev.target.deviceLinkDeviceId === (deviceLinkDeviceId ?? null) && !prev.failed && !prev.loading ? prev.profiles : [],
          loading: false,
          failed: !isUnsupportedSparseProfilesChannel(error),
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick, cacheKey]);

  const resolved = sparseProfilesStateForTarget(snapshot, target);
  const retry = useCallback(() => setTick((current) => current + 1), []);
  if (resolved.loading && cachedRes) {
    return {
      profiles: cachedRes.profiles,
      ...(cachedRes.defaultProfile ? { defaultProfile: cachedRes.defaultProfile } : {}),
      loading: false,
      failed: false,
      retry,
    };
  }
  return {
    ...resolved,
    retry,
  };
}
