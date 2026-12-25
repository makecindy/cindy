import { useCallback, useEffect, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';

const log = createLogger('useProjectFileList');

const CACHE_TTL_MS = 30_000;

const TRUNCATED_CACHE_TTL_MS = 5 * 60_000;

export interface ProjectFileListState {
  files: readonly string[];
  truncated: boolean;
  skippedPaths?: boolean;
  isLoading: boolean;
  error: string | null;
}

interface Snapshot {
  files: readonly string[];
  truncated: boolean;
  skippedPaths?: boolean;
  fetchedAt: number;
  error: string | null;
}

const MAX_CACHED_PROJECT_FILE_LISTS = 16;
const cache = new Map<string, Snapshot>();
const inflight = new Map<string, Promise<{ snap: Snapshot; error: string | null }>>();
const invalidationGen = new Map<string, number>();

subscribeDataOwnerGeneration(() => {
  cache.clear();
  inflight.clear();
  invalidationGen.clear();
});

let nextInvalidationGen = 1;

function bumpInvalidation(cacheKey: string): void {
  invalidationGen.set(cacheKey, nextInvalidationGen++);
}

function isStale(snap: Snapshot, now: number): boolean {
  const ttl = snap.truncated ? TRUNCATED_CACHE_TTL_MS : CACHE_TTL_MS;
  return now - snap.fetchedAt > ttl;
}

async function fetchOnce(
  workdir: string,
  remoteHostId: string | null,
  deviceId: string | null,
  cacheKey: string,
): Promise<{ snap: Snapshot; error: string | null }> {
  const ipc = window.electronAPI?.fileBrowser?.listAllFiles;
  if (!ipc) {
    return {
      snap: { files: [], truncated: false, fetchedAt: Date.now(), error: 'fileBrowser IPC not available' },
      error: 'fileBrowser IPC not available',
    };
  }
  const genAtStart = invalidationGen.get(cacheKey) ?? 0;
  try {
    const res = await fileBrowserApiFor(deviceId).listAllFiles({ workdir, remoteHostId });
    const snap: Snapshot = {
      files: res.files,
      truncated: res.truncated,
      skippedPaths: res.skippedPaths,
      fetchedAt: Date.now(),
      error: res.error ?? null,
    };
    if ((invalidationGen.get(cacheKey) ?? 0) === genAtStart) {
      cache.delete(cacheKey);
      cache.set(cacheKey, snap);
      while (cache.size > MAX_CACHED_PROJECT_FILE_LISTS) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    return { snap, error: res.error ?? null };
  } catch (err) {
    log.error('listAllFiles failed', { workdir, err });
    const cached = cache.get(cacheKey);
    const snap: Snapshot = {
      files: cached?.files ?? [],
      truncated: cached?.truncated ?? false,
      skippedPaths: cached?.skippedPaths,
      fetchedAt: Date.now(),
      error: String(err),
    };
    return { snap, error: String(err) };
  }
}

export interface UseProjectFileListOptions {
  enabled?: boolean;
}

export function useProjectFileList(
  workdir: string,
  remoteHostId: string | null = null,
  deviceId: string | null = null,
  options?: UseProjectFileListOptions,
): ProjectFileListState & {
  refresh: () => void;
} {
  const enabled = options?.enabled ?? true;
  const cacheKey = deviceId
    ? `dev:${deviceId}|${workdir}`
    : remoteHostId
      ? `ssh:${remoteHostId}|${workdir}`
      : workdir;
  const initial = cache.get(cacheKey);
  const [state, setState] = useState<ProjectFileListState>(() => ({
    files: initial?.files ?? [],
    truncated: initial?.truncated ?? false,
    skippedPaths: initial?.skippedPaths,
    isLoading: enabled && !initial,
    error: initial?.error ?? null,
  }));
  const lastFetchedWorkdirRef = useRef<string | null>(null);
  const cacheKeyRef = useRef(cacheKey);
  useEffect(() => {
    cacheKeyRef.current = cacheKey;
  }, [cacheKey]);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  const doFetch = useCallback((wd: string, key: string) => {
    setState((prev) => ({ ...prev, isLoading: true }));
    const genAtStart = invalidationGen.get(key) ?? 0;
    let p = inflight.get(key);
    if (!p) {
      const started = fetchOnce(wd, remoteHostId, deviceId, key);
      p = started;
      inflight.set(key, started);
      void started.finally(() => {
        if (inflight.get(key) === started) inflight.delete(key);
      });
    }
    void p.then(({ snap, error }) => {
      if (cacheKeyRef.current !== key) return;
      if ((invalidationGen.get(key) ?? 0) !== genAtStart) {
        if (enabledRef.current) {
          doFetch(wd, key);
        } else {
          setState((prev) => (prev.isLoading ? { ...prev, isLoading: false } : prev));
        }
        return;
      }
      setState({
        files: snap.files,
        truncated: snap.truncated,
        skippedPaths: snap.skippedPaths,
        isLoading: false,
        error,
      });
    });
  }, [remoteHostId, deviceId]);

  useEffect(() => {
    if (!workdir) {
      setState({ files: [], truncated: false, isLoading: false, error: null });
      return;
    }
    if (!enabled) {
      const snap = cache.get(cacheKey);
      setState({
        files: snap?.files ?? [],
        truncated: snap?.truncated ?? false,
        skippedPaths: snap?.skippedPaths,
        isLoading: false,
        error: snap?.error ?? null,
      });
      if (lastFetchedWorkdirRef.current === cacheKey) lastFetchedWorkdirRef.current = null;
      return;
    }
    const snap = cache.get(cacheKey);
    const now = Date.now();
    if (snap && !isStale(snap, now)) {
      setState({
        files: snap.files,
        truncated: snap.truncated,
        skippedPaths: snap.skippedPaths,
        isLoading: false,
        error: snap.error,
      });
      lastFetchedWorkdirRef.current = cacheKey;
      return;
    }
    if (lastFetchedWorkdirRef.current === cacheKey) return;
    lastFetchedWorkdirRef.current = cacheKey;
    doFetch(workdir, cacheKey);
  }, [workdir, cacheKey, doFetch, enabled]);

  const refresh = useCallback(() => {
    if (!workdir) return;
    cache.delete(cacheKey);
    bumpInvalidation(cacheKey);
    inflight.delete(cacheKey);
    if (!enabled) {
      setState({ files: [], truncated: false, isLoading: false, error: null });
      lastFetchedWorkdirRef.current = null;
      return;
    }
    lastFetchedWorkdirRef.current = cacheKey;
    doFetch(workdir, cacheKey);
  }, [workdir, cacheKey, doFetch, enabled]);

  return { ...state, refresh };
}

export function _resetProjectFileListCache(): void {
  cache.clear();
  inflight.clear();
  invalidationGen.clear();
}
