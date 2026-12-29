import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { observeFileTransferProgress, type FileTransferProgress } from '@/lib/fileTransferProgress';
import { fileBrowserApiFor, onFileTreeEventFor } from '@/lib/fileBrowserTransport';
import { fileTreeEventPaths, hasFileTreeWatcher, onDirectoryAliasChange } from './useFileTree';
import { isPdfPath } from '../lib/pdfExt';
import { isVideoPath } from '../lib/videoExt';
import {
  fileContentScope,
  getCachedFileContent,
  invalidateCachedFile,
  invalidateWorkdirCache,
  setCachedFileContent,
} from '../lib/fileContentCache';

const log = createLogger('useFileContent');

const REREAD_RETRY_MIN_MS = 1_000;
const REREAD_RETRY_MAX_MS = 30_000;

interface FileStat {
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

interface FileReadQueue {
  readonly relPath: string;
  running: boolean;
  pending: boolean;
  failures: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

type PreviewTransfer = {
  kind: 'fetching';
  requestId: string;
  received: number;
  total: number;
  phase?: 'upload' | 'download';
};

export type FileContent =
  | {
      kind: 'text';
      content: string;
      relPath: string;
      size: number;
      mtimeMs: number;
      truncated: boolean;
      notUtf8?: boolean;
      resolvedPath?: string;
    }
  | { kind: 'binary'; stat: FileStat }
  | { kind: 'oversize'; stat: FileStat }
  | PreviewTransfer
  | { kind: 'cached'; stat: FileStat; cachePath: string; stale?: boolean; progress?: PreviewTransfer }
  | { kind: 'error'; message: string }
  | { kind: 'loading' }
  | { kind: 'empty' };

export interface UseFileContentReturn {
  content: FileContent;
  autosaveReady: boolean;
  refresh: (options?: { preserveEditor?: boolean }) => void;
  setLocal: (data: {
    content: string;
    size: number;
    mtimeMs: number;
    truncated: boolean;
    resolvedPath?: string;
  }) => void;
  setPreviewFailed: (failed: boolean, target: { relPath: string; cachePath?: string }) => void;
}

export interface FileContentState {
  workdir: string;
  relPath: string | null;
  content: FileContent;
}

function isContentForRelPath(content: FileContent, relPath: string): boolean {
  switch (content.kind) {
    case 'text':
      return content.relPath === relPath;
    case 'binary':
    case 'oversize':
    case 'cached':
      return content.stat.relPath === relPath;
    case 'loading':
    case 'fetching':
    case 'error':
      return true;
    case 'empty':
      return false;
  }
}

export function getVisibleFileContentState(
  state: FileContentState,
  workdir: string,
  relPath: string | null,
): FileContent {
  if (!workdir || !relPath) return { kind: 'empty' };
  if (
    state.workdir === workdir &&
    state.relPath === relPath &&
    isContentForRelPath(state.content, relPath)
  ) {
    return state.content;
  }
  return { kind: 'loading' };
}

export function useFileContent(
  workdir: string,
  relPath: string | null,
  remoteHostId: string | null = null,
  deviceId: string | null = null,
  visible = true,
): UseFileContentReturn {
  const contentCacheScope = fileContentScope(workdir, remoteHostId, deviceId);
  const target = useMemo(() => ({ scope: contentCacheScope, relPath }), [contentCacheScope, relPath]);
  const openTarget = useRef<typeof target | null>(null);
  useLayoutEffect(() => {
    openTarget.current = target;
    return () => { openTarget.current = null; };
  }, [target]);
  const getWatchedContent = useCallback(() => {
    if (!relPath || !hasFileTreeWatcher(workdir, remoteHostId, deviceId)) return null;
    return getCachedFileContent(contentCacheScope, relPath);
  }, [workdir, remoteHostId, deviceId, contentCacheScope, relPath]);
  const [state, setState] = useState<FileContentState>(() => {
    if (visible && workdir && relPath) {
      const cached = getWatchedContent();
      if (cached) return { workdir, relPath, content: cached };
    }
    return {
      workdir: '',
      relPath: null,
      content: { kind: 'empty' },
    };
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const [refreshTick, setRefreshTick] = useState(0);
  const readEpoch = useRef(0);
  const [awaitingVerification, setAwaitingVerification] = useState(() => {
    if (visible && workdir && relPath) {
      const cached = getWatchedContent();
      if (cached) return cached.kind !== 'text' || cached.truncated;
    }
    return false;
  });
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastReadScope = useRef<string | null>(null);
  const silentRead = useRef<(() => void) | null>(null);
  const readQueue = useRef<FileReadQueue | null>(null);
  const initialReadRef = useRef<{ workdir: string; relPath: string; epoch: number } | null>(null);
  const preserveViewOnRead = useRef(false);
  const failedPreviewRef = useRef<{
    scope: string;
    relPath: string;
    cachePath?: string;
  } | null>(null);
  const isFailedPreview = useCallback(
    (content: FileContent, targetRelPath: string): boolean => {
      const failed = failedPreviewRef.current;
      if (!failed || failed.scope !== contentCacheScope || failed.relPath !== targetRelPath) {
        return false;
      }
      if (content.kind === 'cached') return failed.cachePath === content.cachePath;
      if (content.kind === 'binary') return failed.cachePath === undefined;
      return false;
    },
    [contentCacheScope],
  );
  const setPreviewFailed = useCallback(
    (failed: boolean, target: { relPath: string; cachePath?: string }) => {
      if (failed) {
        failedPreviewRef.current = {
          scope: contentCacheScope,
          relPath: target.relPath,
          cachePath: target.cachePath,
        };
        return;
      }
      const current = failedPreviewRef.current;
      if (
        current &&
        current.scope === contentCacheScope &&
        current.relPath === target.relPath &&
        current.cachePath === target.cachePath
      ) {
        failedPreviewRef.current = null;
      }
    },
    [contentCacheScope],
  );
  const transferObserver = useRef<ReturnType<typeof observeFileTransferProgress> | null>(null);
  const [transfer, setTransfer] = useState<{
    scope: string; relPath: string; progress: PreviewTransfer;
  } | null>(null);

  useEffect(() => {
    readQueue.current = visible && relPath ? { relPath, running: false, pending: false, failures: 0 } : null;
    return () => {
      clearTimeout(readQueue.current?.retryTimer);
      readQueue.current = null;
      transferObserver.current?.dispose();
      transferObserver.current = null;
    };
  }, [contentCacheScope, relPath, visible, refreshTick]);

  const fetchRemotePreview = useCallback(async (
    file: Pick<FileStat, 'relPath' | 'size' | 'mtimeMs'>,
    fallback: FileContent,
    showPreparing = true,
  ): Promise<FileContent> => {
    transferObserver.current?.dispose();
    const report = ({ received, total, phase }: FileTransferProgress) => {
      if (!visibleRef.current || phase === 'pack' || phase === 'extract') return;
      setTransfer({
        scope: contentCacheScope, relPath: file.relPath,
        progress: { kind: 'fetching', requestId: observer.requestId, received, total, phase },
      });
    };
    const observer = observeFileTransferProgress(report);
    transferObserver.current = observer;
    try {
      if (showPreparing) report({ received: 0, total: file.size });
      const copy = await window.electronAPI.fileBrowser.fetchRemote({
        ...file, workdir, remoteHostId, deviceId, requestId: observer.requestId,
      });
      if (!copy.ok) {
        log.warn('fetchRemote failed, falling back', { relPath: file.relPath, message: copy.message });
        return fallback;
      }
      if (copy.stale && fallback.kind === 'cached' && copy.cachePath === fallback.cachePath) return fallback;
      return { kind: 'cached', stat: { ...file, type: 'file' }, cachePath: copy.cachePath, stale: copy.stale === true };
    } catch (error) {
      if (fallback.kind !== 'cached') throw error;
      log.warn('fetchRemote failed, retaining cached preview', error);
      return fallback;
    } finally {
      observer.dispose();
      if (transferObserver.current === observer) {
        transferObserver.current = null;
        setTransfer(null);
      }
    }
  }, [contentCacheScope, workdir, remoteHostId, deviceId]);

  useEffect(() => {
    const epoch = ++readEpoch.current;
    if (!visible) {
      setAwaitingVerification(true);
      preserveViewOnRead.current = true;
      if (relPath && !hasFileTreeWatcher(workdir, remoteHostId, deviceId)) invalidateWorkdirCache(contentCacheScope);
      return;
    }
    const resumeInPlace = preserveViewOnRead.current && lastReadScope.current === contentCacheScope;
    preserveViewOnRead.current = false;
    lastReadScope.current = contentCacheScope;
    if (!workdir || !relPath) {
      failedPreviewRef.current = null;
      setState({ workdir, relPath: null, content: { kind: 'empty' } });
      return;
    }
    const cached = getWatchedContent();
    if (cached) {
      setState({ workdir, relPath, content: cached });
      setAwaitingVerification(cached.kind !== 'text' || cached.truncated);
      return;
    }

    const previous = stateRef.current;
    const resumingFile = resumeInPlace && previous.workdir === workdir && previous.relPath === relPath;
    if (resumingFile && previous.content.kind === 'text' && silentRead.current) {
      silentRead.current();
      return;
    }

    let cancelled = false;
    const stale = () => cancelled || epoch !== readEpoch.current;
    const retainedPreview = resumingFile && (isVideoPath(relPath) || isPdfPath(relPath))
      && (previous.content.kind === 'binary' || previous.content.kind === 'cached')
      && !isFailedPreview(previous.content, relPath) ? previous.content : null;
    const retainOfflinePdf = () => {
      if (!(remoteHostId || deviceId) || retainedPreview?.kind !== 'cached' || !isPdfPath(relPath)) return false;
      setState({ workdir, relPath, content: { ...retainedPreview, stale: true } });
      return true;
    };
    if (!retainedPreview) {
      failedPreviewRef.current = null;
      setState({ workdir, relPath, content: { kind: 'loading' } });
    }
    const loadToken = { workdir, relPath, epoch };
    initialReadRef.current = loadToken;

    void (async () => {
      try {
        const startBigFetch = async (
          size: number,
          mtimeMs: number,
          fallback: FileContent,
        ): Promise<void> => {
          const retained = retainedPreview?.kind === 'cached' ? retainedPreview : null;
          const sameCopy = retained && !retained.stale && retained.stat.size === size && retained.stat.mtimeMs === mtimeMs;
          const content = await fetchRemotePreview(
            { relPath, size, mtimeMs }, retained ? { ...retained, stale: true } : fallback, !sameCopy,
          );
          if (!stale()) setState({ workdir, relPath, content });
        };

        const result = await fileBrowserApiFor(deviceId).readFile({ workdir, relPath, remoteHostId });
        if (stale()) return;
        if (result.ok) {
          if (result.data.truncated && (remoteHostId || deviceId)) {
            await startBigFetch(result.data.size, result.data.mtimeMs, {
              kind: 'text',
              content: result.data.content,
              relPath: result.data.relPath,
              size: result.data.size,
              mtimeMs: result.data.mtimeMs,
              truncated: true,
              notUtf8: result.data.notUtf8,
              resolvedPath: result.data.resolvedPath,
            });
            return;
          }
          setCachedFileContent(contentCacheScope, {
            content: result.data.content,
            relPath: result.data.relPath,
            size: result.data.size,
            mtimeMs: result.data.mtimeMs,
            truncated: result.data.truncated,
            notUtf8: result.data.notUtf8,
            resolvedPath: result.data.resolvedPath,
          });
          if ((remoteHostId || deviceId) && !result.data.notUtf8) {
            void window.electronAPI.fileBrowser.cachePut({
              workdir,
              relPath,
              size: result.data.size,
              mtimeMs: result.data.mtimeMs,
              content: result.data.content,
              remoteHostId,
              deviceId,
            });
          }
          setState({
            workdir,
            relPath,
            content: {
              kind: 'text',
              content: result.data.content,
              relPath: result.data.relPath,
              size: result.data.size,
              mtimeMs: result.data.mtimeMs,
              truncated: result.data.truncated,
              notUtf8: result.data.notUtf8,
              resolvedPath: result.data.resolvedPath,
            },
          });
          setAwaitingVerification(result.data.truncated);
          return;
        }
        if (result.code === 'OVERSIZE' && result.stat) {
          await startBigFetch(result.stat.size, result.stat.mtimeMs, {
            kind: 'oversize',
            stat: result.stat,
          });
          return;
        }
        if (result.code === 'BINARY_FILE') {
          try {
            const stat = await fileBrowserApiFor(deviceId).stat({ workdir, relPath, remoteHostId });
            if (stale()) return;
            if (remoteHostId || deviceId) {
              await startBigFetch(stat.size, stat.mtimeMs, { kind: 'binary', stat });
              return;
            }
            setState({ workdir, relPath, content: { kind: 'binary', stat } });
          } catch (err) {
            if (!stale() && !retainOfflinePdf())
              setState({ workdir, relPath, content: { kind: 'error', message: String(err) } });
          }
          return;
        }
        if (result.code === 'READ_FAILED' && retainOfflinePdf()) return;
        setState({
          workdir,
          relPath,
          content: {
            kind: 'error',
            message: ('message' in result ? result.message : undefined) ?? 'read failed',
          },
        });
      } catch (err) {
        log.warn('readFile threw', err);
        if (stale() || retainOfflinePdf()) return;
        if (remoteHostId || deviceId) {
          try {
            const res = await window.electronAPI.fileBrowser.fetchRemote({
              workdir,
              relPath,
              size: 0,
              mtimeMs: 0,
              remoteHostId,
              deviceId,
            });
            if (!stale() && res.ok) {
              setState({
                workdir,
                relPath,
                content: {
                  kind: 'cached',
                  stat: { relPath, type: 'file', size: 0, mtimeMs: 0 },
                  cachePath: res.cachePath,
                  stale: true,
                },
              });
              return;
            }
          } catch {
          }
        }
        if (!stale()) setState({ workdir, relPath, content: { kind: 'error', message: String(err) } });
      } finally {
        if (initialReadRef.current === loadToken) initialReadRef.current = null;
      }
    })();

    return () => {
      cancelled = true;
      if (initialReadRef.current === loadToken) initialReadRef.current = null;
    };
  }, [workdir, relPath, remoteHostId, deviceId, contentCacheScope, refreshTick, visible, fetchRemotePreview, getWatchedContent, isFailedPreview]);

  useEffect(() => {
    if (!workdir) return;
    let disposed = false;
    const retryLater = (queue: FileReadQueue) => {
      const delay = Math.min(REREAD_RETRY_MIN_MS * 2 ** queue.failures, REREAD_RETRY_MAX_MS);
      queue.failures++;
      queue.retryTimer = setTimeout(() => {
        if (readQueue.current === queue) scheduleRead();
      }, delay);
    };
    const reread = async (queue: FileReadQueue) => {
      if (queue.running) return;
      const isCurrent = () => !disposed && visibleRef.current && readQueue.current === queue;
      const targetRelPath = queue.relPath;
      queue.running = true;
      try {
        while (queue.pending && isCurrent()) {
          queue.pending = false;
          const epoch = readEpoch.current;
          const stale = () => epoch !== readEpoch.current || !isCurrent();
          try {
            const api = fileBrowserApiFor(deviceId);
            const request = { workdir, relPath: targetRelPath, remoteHostId };
            const result = await api.readFile(request);
            if (stale()) continue;
            const unreadable = !result.ok && result.code !== 'BINARY_FILE' && result.code !== 'OVERSIZE';
            if (!unreadable) queue.failures = 0;
            const remote = Boolean(remoteHostId || deviceId);
            if (result.ok && (!result.data.truncated || !remote)) {
              const content = { ...result.data, kind: 'text' as const };
              setCachedFileContent(contentCacheScope, content);
              setState({ workdir, relPath: targetRelPath, content });
              setAwaitingVerification(content.truncated);
              continue;
            }

            const displayed = getVisibleFileContentState(stateRef.current, workdir, targetRelPath);
            if (!result.ok && (
              (result.code === 'BINARY_FILE' && (displayed.kind === 'error' || 'stat' in displayed)) ||
              (result.code === 'OVERSIZE' && 'stat' in displayed)
            )) {
              const stat = result.code === 'OVERSIZE' ? result.stat : await api.stat(request);
              if (stale()) continue;
              const failed = isFailedPreview(displayed, targetRelPath);
              const hasCopy = 'stat' in displayed && !failed && (!remote || (displayed.kind === 'cached' && !displayed.stale));
              if (hasCopy && displayed.stat.mtimeMs === stat.mtimeMs && displayed.stat.size === stat.size) {
                if (!queue.pending) setAwaitingVerification(false);
                continue;
              }
              if (failed) {
                setRefreshTick(t => t + 1);
                continue;
              }
              const placeholder: FileContent = { kind: result.code === 'BINARY_FILE' ? 'binary' : 'oversize', stat };
              const content = remote
                ? await fetchRemotePreview(
                    { relPath: targetRelPath, size: stat.size, mtimeMs: stat.mtimeMs },
                    displayed.kind === 'cached' ? { ...displayed, stale: true } : placeholder,
                  )
                : placeholder;
              if (!stale()) {
                setState({ workdir, relPath: targetRelPath, content });
                if (!queue.pending) setAwaitingVerification(false);
              }
              continue;
            }

            if (displayed.kind === 'loading' || (displayed.kind !== 'text' && result.ok && result.data.truncated)) {
              setRefreshTick(t => t + 1);
            } else if (unreadable && displayed.kind === 'text') {
              retryLater(queue);
            }
          } catch (err) {
            log.warn('silent re-read on change failed', err);
            if (!stale()) {
              if (stateRef.current.content.kind === 'loading') {
                setRefreshTick(t => t + 1);
              } else if (stateRef.current.content.kind === 'text') {
                retryLater(queue);
              }
            }
          }
        }
      } finally {
        queue.running = false;
      }
    };
    const scheduleRead = () => {
      const queue = readQueue.current;
      if (!queue || !visibleRef.current || disposed) return;
      clearTimeout(queue.retryTimer);
      setAwaitingVerification(true);
      readEpoch.current++;
      if (queue.pending) return;
      queue.pending = true;
      queueMicrotask(() => { void reread(queue); });
    };
    silentRead.current = scheduleRead;
    const changed = (event: { workdir: string; relPath: string }) => {
      if (event.workdir !== workdir) return;
      const changedPaths = fileTreeEventPaths(workdir, event.relPath, remoteHostId, deviceId);
      for (const changedPath of changedPaths) {
        if (changedPath === '') invalidateWorkdirCache(contentCacheScope);
        else invalidateCachedFile(contentCacheScope, changedPath);
      }
      const current = readQueue.current?.relPath;
      if (current && [...changedPaths].some(p => p === '' || current === p || current.startsWith(`${p}/`))) {
        scheduleRead();
      }
    };
    const off = onFileTreeEventFor(deviceId, changed);
    const offAlias = onDirectoryAliasChange(event => {
      if (event.remoteHostId === remoteHostId && event.deviceId === deviceId) changed(event);
    });
    return () => { disposed = true; silentRead.current = null; off(); offAlias(); };
  }, [workdir, remoteHostId, deviceId, contentCacheScope, fetchRemotePreview, isFailedPreview]);

  useEffect(() => {
    if (!workdir) return;
    return () => {
      if (!hasFileTreeWatcher(workdir, remoteHostId, deviceId)) invalidateWorkdirCache(contentCacheScope);
    };
  }, [workdir, contentCacheScope, remoteHostId, deviceId]);

  const refresh = useCallback((options?: { preserveEditor?: boolean }) => {
    if (!relPath) return;
    invalidateCachedFile(contentCacheScope, relPath);
    if (options?.preserveEditor) {
      const displayed = getVisibleFileContentState(stateRef.current, workdir, relPath);
      if (displayed.kind === 'text' && visibleRef.current && lastReadScope.current === contentCacheScope && silentRead.current) {
        silentRead.current();
        return;
      }
      preserveViewOnRead.current = true;
    }
    setAwaitingVerification(true);
    readEpoch.current++;
    setRefreshTick((t) => t + 1);
  }, [contentCacheScope, workdir, relPath]);

  const verifyDisk = useCallback(() => {
    if (visibleRef.current && silentRead.current) {
      silentRead.current();
    } else {
      readEpoch.current++;
      setAwaitingVerification(true);
    }
  }, []);

  const setLocal = useCallback(
    (data: { content: string; size: number; mtimeMs: number; truncated: boolean; resolvedPath?: string }) => {
      if (!relPath) return;
      const current = openTarget.current;
      if (current !== target) {
        invalidateCachedFile(contentCacheScope, relPath);
        if (current?.scope === contentCacheScope && current.relPath === relPath) verifyDisk();
        return;
      }
      const queue = readQueue.current;
      const hasPendingReread = Boolean(
        queue && queue.relPath === relPath && (queue.running || queue.pending || queue.failures > 0),
      );
      const hasPendingInitialLoad = Boolean(
        initialReadRef.current &&
        initialReadRef.current.workdir === workdir &&
        initialReadRef.current.relPath === relPath,
      );
      setCachedFileContent(contentCacheScope, {
        content: data.content,
        relPath,
        size: data.size,
        mtimeMs: data.mtimeMs,
        truncated: data.truncated,
        resolvedPath: data.resolvedPath,
      });
      setState({
        workdir,
        relPath,
        content: {
          kind: 'text',
          content: data.content,
          relPath,
          size: data.size,
          mtimeMs: data.mtimeMs,
          truncated: data.truncated,
          resolvedPath: data.resolvedPath,
        },
      });
      if (hasPendingReread || hasPendingInitialLoad) verifyDisk();
    },
    [contentCacheScope, workdir, relPath, target, verifyDisk],
  );

  let content = getVisibleFileContentState(state, workdir, relPath);
  if (content.kind === 'loading' && visible && workdir && relPath) {
    const cached = getWatchedContent();
    if (cached) content = cached;
  }
  if (visible && transfer?.scope === contentCacheScope && transfer.relPath === relPath
      && transfer.progress.requestId === transferObserver.current?.requestId) {
    content = content.kind === 'cached' ? { ...content, progress: transfer.progress } : transfer.progress;
  }
  return {
    content,
    autosaveReady: visible && !awaitingVerification,
    refresh,
    setLocal,
    setPreviewFailed,
  };
}
