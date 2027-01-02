import { useCallback, useEffect, useRef, useState } from 'react';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { gitReviewApiFor } from '@/lib/gitReviewTransport';
import { makerChatStore } from '@/lib/makerChatStore';
import { onRepositoryTrusted } from '@/lib/repositoryTrust';
import type {
  ReviewBranchDiffData,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewData,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewReposResult,
} from '@/lib/gitReview.types';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('rightSidebar.review.git');
const REFRESH_DEBOUNCE_MS = 350;
const FILE_DIFF_BATCH_CONCURRENCY = 6;
const reviewLoadCache = createOwnerScopedLruCache<string, unknown>(48);

type ReviewTurnActivityStore = Pick<typeof makerChatStore, 'getRunningSnapshot' | 'subscribe'>;

export function subscribeReviewRefreshOnTurnEnd(
  sessionId: string,
  callbacks: {
    onTurnEnd: () => void;
    cancelPendingRefresh: () => void;
  },
  store: ReviewTurnActivityStore = makerChatStore,
): () => void {
  let wasRunning = store.getRunningSnapshot().get(sessionId)?.isRunning === true;
  const unsubscribe = store.subscribe(sessionId, () => {
    const isRunning = store.getRunningSnapshot().get(sessionId)?.isRunning === true;
    if (wasRunning && !isRunning) callbacks.onTurnEnd();
    if (!wasRunning && isRunning) callbacks.cancelPendingRefresh();
    wasRunning = isRunning;
  });
  return () => {
    unsubscribe();
    callbacks.cancelPendingRefresh();
  };
}

interface LoadState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  errorCode: string | null;
  refresh: () => void;
  setData: (data: T) => void;
}

type CancelableCallback = (() => void) & { cancel: () => void };

function useDebouncedCallback(cb: () => void, delayMs: number): CancelableCallback {
  const timerRef = useRef<number | null>(null);
  const cbRef = useRef(cb);
  cbRef.current = cb;
  const cancel = useCallback(() => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  const debounced = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      cbRef.current();
    }, delayMs);
  }, [delayMs]);
  const cancelable = debounced as CancelableCallback;
  cancelable.cancel = cancel;
  return cancelable;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      out[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

function useGitReviewLoad<T>(
  sessionId: string | null,
  fetch: (sessionId: string) => Promise<T>,
  logLabel: string,
  options: {
    cacheKey?: string | null;
    preserveWhenDisabled?: boolean;
    scopeKey?: string | null;
    enabled?: boolean;
  } = {},
): LoadState<T> {
  const cacheKey = options.cacheKey ?? null;
  const preserveWhenDisabled = options.preserveWhenDisabled ?? false;
  const enabled = options.enabled ?? true;
  const scopeKey = options.scopeKey ?? cacheKey;
  const [data, setDataState] = useState<T | null>(() => {
    const cached = cacheKey ? (reviewLoadCache.get(cacheKey) as T | undefined) : undefined;
    return cached ?? null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const requestRef = useRef(0);
  const [paintedScopeKey, setPaintedScopeKey] = useState(scopeKey);
  const [paintedCacheKey, setPaintedCacheKey] = useState(cacheKey);
  if (paintedScopeKey !== scopeKey || paintedCacheKey !== cacheKey) {
    const scopeChanged = paintedScopeKey !== scopeKey;
    setPaintedScopeKey(scopeKey);
    setPaintedCacheKey(cacheKey);
    const cached = cacheKey ? (reviewLoadCache.get(cacheKey) as T | undefined) : undefined;
    if (scopeChanged) {
      requestRef.current += 1;
      setLoading(false);
    }
    if (cached !== undefined) {
      setDataState(cached);
    } else if (scopeChanged && (scopeKey !== null || !preserveWhenDisabled)) {
      setDataState(null);
      setError(null);
      setErrorCode(null);
    }
  }
  const setData = useCallback(
    (next: T) => {
      setDataState(next);
      if (cacheKey) reviewLoadCache.set(cacheKey, next);
    },
    [cacheKey],
  );

  const pendingDebouncedRefreshRef = useRef(false);

  const load = useCallback(() => {
    pendingDebouncedRefreshRef.current = false;
    if (!sessionId) {
      requestRef.current += 1;
      if (!preserveWhenDisabled) setDataState(null);
      setError(null);
      setErrorCode(null);
      setLoading(false);
      return;
    }
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    const ownerAtStart = getDataOwnerGeneration();
    setLoading(true);
    fetch(sessionId)
      .then((next) => {
        const ownerNow = getDataOwnerGeneration();
        if (
          requestRef.current !== requestId ||
          ownerNow.generation !== ownerAtStart.generation ||
          ownerNow.dataOwnerId !== ownerAtStart.dataOwnerId
        ) {
          return;
        }
        setData(next);
        setError(null);
        setErrorCode(null);
      })
      .catch((err) => {
        const ownerNow = getDataOwnerGeneration();
        if (
          requestRef.current !== requestId ||
          ownerNow.generation !== ownerAtStart.generation ||
          ownerNow.dataOwnerId !== ownerAtStart.dataOwnerId
        ) {
          return;
        }
        const ipcErr = extractIpcError(err);
        setError(ipcErr?.message ?? (err instanceof Error ? err.message : String(err)));
        setErrorCode(ipcErr?.code ?? null);
        log.warn(logLabel, { sessionId, message: ipcErr?.message ?? String(err) });
      })
      .finally(() => {
        if (requestRef.current === requestId) setLoading(false);
      });
  }, [sessionId, fetch, logLabel, preserveWhenDisabled, setData]);
  const debouncedLoad = useDebouncedCallback(load, REFRESH_DEBOUNCE_MS);
  const prevLoadRef = useRef<typeof load | null>(null);
  const hasLoadedRef = useRef(false);
  const dirtyWhileHiddenRef = useRef(false);

  const scheduleDebouncedRefresh = useCallback(() => {
    pendingDebouncedRefreshRef.current = true;
    debouncedLoad();
  }, [debouncedLoad]);

  const cancelTurnStartRefresh = useCallback(() => {
    pendingDebouncedRefreshRef.current = false;
    debouncedLoad.cancel();
  }, [debouncedLoad]);

  useEffect(() => {
    const loadChanged = prevLoadRef.current !== load;
    if (loadChanged) {
      prevLoadRef.current = load;
      hasLoadedRef.current = false;
    }
    if (!enabled) {
      debouncedLoad.cancel();
      if (loadChanged || !hasLoadedRef.current || pendingDebouncedRefreshRef.current) {
        dirtyWhileHiddenRef.current = true;
        pendingDebouncedRefreshRef.current = false;
      }
      return;
    }
    if (!hasLoadedRef.current || dirtyWhileHiddenRef.current) {
      hasLoadedRef.current = true;
      dirtyWhileHiddenRef.current = false;
      pendingDebouncedRefreshRef.current = false;
      load();
    }
  }, [debouncedLoad, enabled, load]);

  useEffect(() => {
    if (!sessionId) return;
    if (!enabled) {
      const markDirty = () => {
        dirtyWhileHiddenRef.current = true;
      };
      window.addEventListener('focus', markDirty);
      const unsubscribe = subscribeReviewRefreshOnTurnEnd(sessionId, {
        onTurnEnd: markDirty,
        cancelPendingRefresh: debouncedLoad.cancel,
      });
      return () => {
        window.removeEventListener('focus', markDirty);
        unsubscribe();
      };
    }
    const onFocus = () => scheduleDebouncedRefresh();
    window.addEventListener('focus', onFocus);
    let active = true;
    const unsubscribe = subscribeReviewRefreshOnTurnEnd(sessionId, {
      onTurnEnd: scheduleDebouncedRefresh,
      cancelPendingRefresh: () => {
        if (active) {
          cancelTurnStartRefresh();
        } else {
          debouncedLoad.cancel();
        }
      },
    });
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
      unsubscribe();
    };
  }, [sessionId, enabled, debouncedLoad, scheduleDebouncedRefresh, cancelTurnStartRefresh]);

  useEffect(() => {
    if (!sessionId) return;
    return onRepositoryTrusted(() => {
      if (enabled) load();
      else dirtyWhileHiddenRef.current = true;
    });
  }, [sessionId, enabled, load]);

  return { data, loading, error, errorCode, refresh: load, setData };
}

export function useReviewRepos(
  sessionId: string | null,
  workdir: string | null = null,
  enabled = true,
): LoadState<ReviewReposResult> {
  const fetchRepos = useCallback((currentSessionId: string) => {
    const api = window.electronAPI?.gitReview?.repos;
    if (!api) {
      return Promise.resolve<ReviewReposResult>({
        eligible: false,
        repos: [],
        defaultRepoPath: null,
        activeAutoRepo: null,
        truncated: false,
        truncatedReason: null,
      });
    }
    return api({ sessionId: currentSessionId });
  }, []);
  return useGitReviewLoad(sessionId, fetchRepos, 'git review repos failed', {
    cacheKey: sessionId ? `local:repos:${sessionId}:${workdir ?? ''}` : null,
    scopeKey: sessionId ? `local:repos:${sessionId}:${workdir ?? ''}` : null,
    enabled,
  });
}

export function useReviewGitState(
  sessionId: string | null,
  ignoreWhitespace = false,
  deviceId: string | null = null,
  workdir: string | null = null,
  enabled = true,
  repoPath: string | null = null,
): LoadState<ReviewData> {
  const fetchReviewData = useCallback(
    (currentSessionId: string) =>
      gitReviewApiFor(deviceId).get({
        sessionId: currentSessionId,
        ignoreWhitespace,
        ...(repoPath ? { repoPath } : {}),
      }),
    [deviceId, ignoreWhitespace, repoPath],
  );
  return useGitReviewLoad(sessionId, fetchReviewData, 'git review load failed', {
    cacheKey: sessionId
      ? `${deviceId ?? 'local'}:worktree:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${ignoreWhitespace ? 'w' : 'plain'}`
      : null,
    scopeKey: sessionId ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
    enabled,
  });
}

export function useReviewDirtySummary(
  sessionId: string | null,
  deviceId: string | null = null,
  repoPath: string | null = null,
): LoadState<ReviewDirtySummary> {
  const fetchReviewSummary = useCallback(
    (currentSessionId: string) =>
      gitReviewApiFor(deviceId).summary({
        sessionId: currentSessionId,
        ...(repoPath ? { repoPath } : {}),
      }),
    [deviceId, repoPath],
  );
  return useGitReviewLoad(sessionId, fetchReviewSummary, 'git review summary failed', {
    cacheKey: sessionId ? `${deviceId ?? 'local'}:summary:${sessionId}:${repoPath ?? ''}` : null,
    scopeKey: sessionId ? `${deviceId ?? 'local'}:${sessionId}:${repoPath ?? ''}` : null,
  });
}

export function useReviewCommits(
  sessionId: string | null,
  baseRef: string | null,
  deviceId: string | null = null,
  workdir: string | null = null,
  enabled = true,
  repoPath: string | null = null,
): LoadState<ReviewCommitListData> {
  const fetchReviewCommits = useCallback(
    (currentSessionId: string) =>
      gitReviewApiFor(deviceId).commits({
        sessionId: currentSessionId,
        baseRef,
        ...(repoPath ? { repoPath } : {}),
      }),
    [baseRef, deviceId, repoPath, workdir],
  );
  return useGitReviewLoad(sessionId, fetchReviewCommits, 'git review commits failed', {
    cacheKey: sessionId
      ? `${deviceId ?? 'local'}:commits:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${baseRef ?? 'default'}`
      : null,
    scopeKey: sessionId ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
    enabled,
  });
}

export function useReviewCommitDiff(
  sessionId: string | null,
  oid: string | null,
  ignoreWhitespace = false,
  deviceId: string | null = null,
  workdir: string | null = null,
  enabled = true,
  repoPath: string | null = null,
): LoadState<ReviewCommitDiffData> {
  const fetchCommitDiff = useCallback(
    (currentSessionId: string) => {
      if (!oid) return Promise.reject(new Error('commit oid is required'));
      return gitReviewApiFor(deviceId).commitDiff({
        sessionId: currentSessionId,
        oid,
        ignoreWhitespace,
        ...(repoPath ? { repoPath } : {}),
      });
    },
    [deviceId, ignoreWhitespace, oid, repoPath],
  );
  return useGitReviewLoad(
    sessionId && oid ? sessionId : null,
    fetchCommitDiff,
    'git review commit diff failed',
    {
      cacheKey:
        sessionId && oid
          ? `${deviceId ?? 'local'}:commit:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${oid}:${ignoreWhitespace ? 'w' : 'plain'}`
          : null,
      scopeKey: sessionId && oid ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
      preserveWhenDisabled: true,
      enabled,
    },
  );
}

export function useReviewBranchDiff(
  sessionId: string | null,
  baseRef: string | null,
  ignoreWhitespace = false,
  enabled = true,
  deviceId: string | null = null,
  workdir: string | null = null,
  repoPath: string | null = null,
): LoadState<ReviewBranchDiffData> {
  const fetchBranchDiff = useCallback(
    (currentSessionId: string) =>
      gitReviewApiFor(deviceId).branchDiff({
        sessionId: currentSessionId,
        baseRef,
        ignoreWhitespace,
        ...(repoPath ? { repoPath } : {}),
      }),
    [baseRef, deviceId, ignoreWhitespace, repoPath],
  );
  return useGitReviewLoad(
    sessionId && enabled ? sessionId : null,
    fetchBranchDiff,
    'git review branch diff failed',
    {
      cacheKey: sessionId
        ? `${deviceId ?? 'local'}:branch:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${baseRef ?? 'default'}:${ignoreWhitespace ? 'w' : 'plain'}`
        : null,
      scopeKey: sessionId ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
      preserveWhenDisabled: true,
    },
  );
}

export function useReviewFileDiff(
  sessionId: string | null,
  request: ReviewFileDiffRequest | null,
  refreshVersion = 0,
  deviceId: string | null = null,
  workdir: string | null = null,
  enabled = true,
  repoPath: string | null = null,
): LoadState<ReviewFileDiffData> {
  const source = request?.source ?? null;
  const path = request?.path ?? null;
  const oldPath = request?.oldPath ?? null;
  const commitOid = request?.commitOid ?? null;
  const branchBaseRef = request?.branchBaseRef ?? null;
  const ignoreWhitespace = request?.ignoreWhitespace === true;
  const fetchFileDiff = useCallback(
    (currentSessionId: string) => {
      if (!source || !path) return Promise.reject(new Error('file diff request is required'));
      return gitReviewApiFor(deviceId).fileDiff({
        sessionId: currentSessionId,
        source,
        path,
        oldPath,
        commitOid,
        branchBaseRef,
        ignoreWhitespace,
        ...(repoPath ? { repoPath } : {}),
      });
    },
    [branchBaseRef, commitOid, deviceId, ignoreWhitespace, oldPath, path, refreshVersion, repoPath, source],
  );
  const cacheKey =
    sessionId && source && path
      ? `${deviceId ?? 'local'}:file:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${source}:${commitOid ?? branchBaseRef ?? 'worktree'}:${oldPath ?? ''}:${path}:${ignoreWhitespace ? 'w' : 'plain'}`
      : null;
  return useGitReviewLoad(
    sessionId && source && path ? sessionId : null,
    fetchFileDiff,
    'git review file diff failed',
    {
      cacheKey,
      scopeKey: sessionId && source && path ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
      preserveWhenDisabled: true,
      enabled,
    },
  );
}

export function useReviewFileDiffs(
  sessionId: string | null,
  requests: readonly ReviewFileDiffRequest[],
  deviceId: string | null = null,
  workdir: string | null = null,
  enabled = true,
  repoPath: string | null = null,
): LoadState<ReviewFileDiffData[]> {
  const requestKey =
    requests.length > 0
      ? JSON.stringify(
          requests.map((request) => ({
            source: request.source,
            path: request.path,
            oldPath: request.oldPath ?? null,
            commitOid: request.commitOid ?? null,
            branchBaseRef: request.branchBaseRef ?? null,
            ignoreWhitespace: request.ignoreWhitespace === true,
          })),
        )
      : null;
  const fetchFileDiffs = useCallback(
    (currentSessionId: string) =>
      mapWithConcurrency(requests, FILE_DIFF_BATCH_CONCURRENCY, (request) =>
        gitReviewApiFor(deviceId).fileDiff({
          sessionId: currentSessionId,
          source: request.source,
          path: request.path,
          oldPath: request.oldPath ?? null,
          commitOid: request.commitOid ?? null,
          branchBaseRef: request.branchBaseRef ?? null,
          ignoreWhitespace: request.ignoreWhitespace === true,
          ...(repoPath ? { repoPath } : {}),
        }),
      ),
    [deviceId, repoPath, requestKey],
  );
  return useGitReviewLoad(
    sessionId && requestKey ? sessionId : null,
    fetchFileDiffs,
    'git review file diff batch failed',
    {
      cacheKey:
        sessionId && requestKey
          ? `${deviceId ?? 'local'}:files:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}:${requestKey}`
          : null,
      scopeKey: sessionId && requestKey ? `${deviceId ?? 'local'}:${sessionId}:${workdir ?? ''}:${repoPath ?? ''}` : null,
      preserveWhenDisabled: false,
      enabled,
    },
  );
}
