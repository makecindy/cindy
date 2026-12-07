/**
 * useFileContent — fetches one file's contents via main IPC.
 *
 * Three terminal states for a (workdir, relPath) pair:
 *   - { kind: 'text', content, truncated, size, mtimeMs }    — readable text
 *   - { kind: 'binary', stat }                                — render placeholder
 *   - { kind: 'error', message }                              — generic failure
 *
 * Cache 策略 (lib/fileContentCache.ts):
 *   - 模块级 LRU, 按 (workdir, relPath) key, 命中即同步 setState 不发 IPC。
 *   - chokidar 'change'/'unlink' 事件 → 主动 invalidate, 保证下次切回时拿
 *     磁盘最新; refresh() 也会 invalidate (用户保存后让 onSaved 回调显式刷)。
 *   - 容量: 8 条 / 16 MiB, 防止用户在 50+ 文件之间切换时 heap 阶梯式涨。
 *   - binary / error / loading 不入 cache。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { observeFileTransferProgress, type FileTransferProgress } from '@/lib/fileTransferProgress';
import { fileBrowserApiFor, onFileTreeEventFor } from '@/lib/fileBrowserTransport';
import { fileTreeEventPaths, hasFileTreeWatcher, onDirectoryAliasChange } from './useFileTree';
import { isVideoPath } from '../lib/videoExt';
import {
  fileContentScope,
  getCachedFileContent,
  invalidateCachedFile,
  invalidateWorkdirCache,
  setCachedFileContent,
} from '../lib/fileContentCache';

const log = createLogger('useFileContent');
const readersByScope = new Map<string, number>();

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
      resolvedPath?: string;
    }
  | { kind: 'binary'; stat: FileStat }
  /** 远程文本文件超出传输上限(device-link 帧限预判):渲染"文件过大"占位卡。 */
  | { kind: 'oversize'; stat: FileStat }
  /** 大文件取回进行中(SSH 分片 / device OSS):渲染进度。 */
  | PreviewTransfer
  /** 大文件已取回到本地缓存:占位卡 + 「在系统中打开」(cachePath 是本地文件)。
   *  stale = 实时取回失败后回落的历史副本(可能不是远端最新版),UI 需标注。 */
  | { kind: 'cached'; stat: FileStat; cachePath: string; stale?: boolean; progress?: PreviewTransfer }
  | { kind: 'error'; message: string }
  | { kind: 'loading' }
  | { kind: 'empty' };

export interface UseFileContentReturn {
  content: FileContent;
  /** A retained editor may autosave again after its visible copy is verified. */
  autosaveReady: boolean;
  /** Force a refetch of the current (workdir, relPath). Used after save. */
  refresh: (options?: { preserveEditor?: boolean }) => void;
  /**
   * 用调用方已经握有的 fresh content 同步把 cache + state 推到 text 分支,
   * 不发 IPC、不进 loading 中间态。专为 save-after 场景:editor 里的 next
   * 内容已经写到磁盘,根本没必要再读回来 —— 走 refresh() 会因为先 invalidate
   * cache 再 effect 重跑命中 miss、setState({ kind: 'loading' }) 闪一帧空白。
   */
  setLocal: (data: {
    content: string;
    size: number;
    mtimeMs: number;
    truncated: boolean;
    resolvedPath?: string;
  }) => void;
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

/**
 * @param remoteHostId 非空 = SSH remote 会话:readFile/stat 经 main 路由到远端
 *   file-service。cache key 不区分 remote(workdir 是远端绝对路径,与本地路径
 *   天然不撞);remote 下无 chokidar 事件,cache 失效靠 refresh()/setLocal()。
 */
export function useFileContent(
  workdir: string,
  relPath: string | null,
  remoteHostId: string | null = null,
  deviceId: string | null = null,
  visible = true,
): UseFileContentReturn {
  const [state, setState] = useState<FileContentState>({
    workdir: '',
    relPath: null,
    content: { kind: 'empty' },
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  // refresh 计数器:bump 一次触发下面 effect 重跑(包含 IPC 重读)。
  const [refreshTick, setRefreshTick] = useState(0);
  const readEpoch = useRef(0);
  const [awaitingVerification, setAwaitingVerification] = useState(false);

  // 内容缓存的作用域键:远程会话必须把传输端点编进 key——不同 SSH 主机 /
  // 被控设备可能暴露相同绝对路径 workdir,仅按 workdir|relPath 会串缓存
  // (A 机的内容渲染成 B 机的文件,保存时反向覆写)。本地会话保持裸 workdir。
  const contentCacheScope = fileContentScope(workdir, remoteHostId, deviceId);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastReadScope = useRef<string | null>(null);
  const silentRead = useRef<(() => void) | null>(null);
  const readQueue = useRef<FileReadQueue | null>(null);
  const preserveViewOnRead = useRef(false);
  const transferObserver = useRef<ReturnType<typeof observeFileTransferProgress> | null>(null);
  const [transfer, setTransfer] = useState<{
    scope: string; relPath: string; progress: PreviewTransfer;
  } | null>(null);

  useEffect(() => {
    // A return visit to the same path can overlap a download from the previous visit.
    readQueue.current = visible && relPath ? { relPath, running: false, pending: false } : null;
    return () => {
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
      // A read-only external file may not have a tree watcher of its own.
      if (relPath && !hasFileTreeWatcher(workdir, remoteHostId, deviceId)) invalidateCachedFile(contentCacheScope, relPath);
      return;
    }
    const resumeInPlace = preserveViewOnRead.current && lastReadScope.current === contentCacheScope;
    preserveViewOnRead.current = false;
    lastReadScope.current = contentCacheScope;
    if (!workdir || !relPath) {
      setState({ workdir, relPath: null, content: { kind: 'empty' } });
      return;
    }
    // Cache 命中 → 同步 setState, 不进入 loading 中间态, 不发 IPC。
    // 切 tab 来回点的"瞬切"体验全靠这条; refresh()/chokidar evict 后会回退
    // 到 miss 路径, 触发真 IPC 拿最新。
    const cached = getCachedFileContent(contentCacheScope, relPath);
    if (cached) {
      setState({ workdir, relPath, content: cached });
      setAwaitingVerification(cached.kind !== 'text' || cached.truncated);
      return;
    }

    // Keep the editor mounted when refreshing an already displayed document.
    // The same silent path as watcher edits preserves its draft and selection.
    const previous = stateRef.current;
    const resumingFile = resumeInPlace && previous.workdir === workdir && previous.relPath === relPath;
    if (resumingFile && previous.content.kind === 'text' && silentRead.current) {
      silentRead.current();
      return;
    }

    let cancelled = false;
    const stale = () => cancelled || epoch !== readEpoch.current;
    // Recheck the file without replacing a paused player and losing its playhead.
    const retainedVideo = resumingFile && isVideoPath(relPath)
      && (previous.content.kind === 'binary' || previous.content.kind === 'cached') ? previous.content : null;
    if (!retainedVideo) setState({ workdir, relPath, content: { kind: 'loading' } });

    void (async () => {
      try {
        // 大文件取回(>2MiB inline 上限):进度态 → 本地缓存 → cached 卡;
        // 失败回落 fallback(SSH=截断文本仍可看,device=oversize 占位)。
        const startBigFetch = async (
          size: number,
          mtimeMs: number,
          fallback: FileContent,
        ): Promise<void> => {
          const retained = retainedVideo?.kind === 'cached' ? retainedVideo : null;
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
            // 远程截断文本:自动取回完整文件(本地会话维持原截断视图,不取)。
            await startBigFetch(result.data.size, result.data.mtimeMs, {
              kind: 'text',
              content: result.data.content,
              relPath: result.data.relPath,
              size: result.data.size,
              mtimeMs: result.data.mtimeMs,
              truncated: true,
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
            resolvedPath: result.data.resolvedPath,
          });
          if (remoteHostId || deviceId) {
            // 远程小文件写穿磁盘缓存(fire-and-forget):断线兜底对大小文件
            // 语义一致——大文件靠取回缓存,小文件靠这里。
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
              resolvedPath: result.data.resolvedPath,
            },
          });
          setAwaitingVerification(result.data.truncated);
          return;
        }
        if (result.code === 'OVERSIZE' && result.stat) {
          // 超帧限的大文件:走取回管线;失败回落"文件过大"占位卡。
          await startBigFetch(result.stat.size, result.stat.mtimeMs, {
            kind: 'oversize',
            stat: result.stat,
          });
          return;
        }
        if (result.code === 'BINARY_FILE') {
          // Need stat for the placeholder card (size + mtime).
          try {
            const stat = await fileBrowserApiFor(deviceId).stat({ workdir, relPath, remoteHostId });
            if (stale()) return;
            if (remoteHostId || deviceId) {
              // 远程二进制(图片/视频/任意文件):走取回管线,缓存副本可预览
              // (图片/PDF/视频)或占位卡本地打开;失败回落远程占位。
              await startBigFetch(stat.size, stat.mtimeMs, { kind: 'binary', stat });
              return;
            }
            setState({ workdir, relPath, content: { kind: 'binary', stat } });
          } catch (err) {
            if (!stale())
              setState({ workdir, relPath, content: { kind: 'error', message: String(err) } });
          }
          return;
        }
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
        if (stale()) return;
        // 远程读失败(断线等):尝试用本地历史缓存副本兜底展示(main 侧按路径
        // 身份前缀捞最近副本;size/mtime 传 0,identity 校验由 stale 分支跳过)。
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
                  // 断线兜底捞的历史副本,一律按 stale 标注
                  stale: true,
                },
              });
              return;
            }
          } catch {
            // 兜底失败 → 落原错误态
          }
        }
        if (!stale()) setState({ workdir, relPath, content: { kind: 'error', message: String(err) } });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [workdir, relPath, remoteHostId, deviceId, contentCacheScope, refreshTick, visible, fetchRemotePreview]);

  // chokidar push events → cache evict + 当前文件静默重读。
  //   - 任何文件被改 / 被删 都要 invalidate 该 entry, 否则下次切回时仍然看到
  //     stale 内容 (跟 useFileTree 同样的设计教训, listener 全程一根)。
  //   - 改动的恰好是当前打开的文件 → 后台直接重读, 拿到结果再 setState 推新
  //     内容。**不进 loading 中间态**, 否则用户视觉上会闪一帧空白(VSCode 标准
  //     体验是"agent 改完文件, 预览区无感更新")。
  //   - 原子替换写入在 macOS 上可能表现为 delete + create, 所以 add 也要按
  //     当前文件内容变更处理。
  //   - 删除/目录变化也失效后代；已显示的正文在重读失败时保留，保存仍校验目标。
  useEffect(() => {
    if (!workdir) return;
    // 三路事件同形:本地 / SSH(main 桥接 daemon 帧)走 fileBrowser.onEvent,
    // device-link 走 onRemotePush 过滤 —— transport 统一,按 workdir 过滤后
    // 逻辑与本地完全一致。
    let disposed = false;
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
            const remote = Boolean(remoteHostId || deviceId);
            if (result.ok && (!result.data.truncated || !remote)) {
              const content = { ...result.data, kind: 'text' as const };
              setCachedFileContent(contentCacheScope, content);
              setState({ workdir, relPath: targetRelPath, content });
              setAwaitingVerification(content.truncated);
              continue;
            }

            const displayed = getVisibleFileContentState(stateRef.current, workdir, targetRelPath);
            if ('stat' in displayed && !result.ok && (result.code === 'BINARY_FILE' || result.code === 'OVERSIZE')) {
              const stat = result.code === 'OVERSIZE' ? result.stat : await api.stat(request);
              if (stale()) continue;
              const hasCopy = !remote || (displayed.kind === 'cached' && !displayed.stale);
              if (hasCopy && displayed.stat.mtimeMs === stat.mtimeMs && displayed.stat.size === stat.size) continue;
              const placeholder: FileContent = { kind: result.code === 'BINARY_FILE' ? 'binary' : 'oversize', stat };
              const content = remote
                ? await fetchRemotePreview(
                    { relPath: targetRelPath, size: stat.size, mtimeMs: stat.mtimeMs },
                    displayed.kind === 'cached' ? { ...displayed, stale: true } : placeholder,
                  )
                : placeholder;
              if (!stale()) setState({ workdir, relPath: targetRelPath, content });
              continue;
            }

            // An event can supersede an unfinished load. Keep an open text
            // editor and its draft intact if the replacement cannot be read as text.
            if (displayed.kind === 'loading' || (displayed.kind !== 'text' && result.ok && result.data.truncated)) {
              setRefreshTick(t => t + 1);
            }
          } catch (err) {
            log.warn('silent re-read on change failed', err);
            if (!stale() && stateRef.current.content.kind === 'loading') {
              setRefreshTick(t => t + 1);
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
        // Invalidate in-flight reads synchronously; an A response must not
        // repopulate the cache after the directory has changed to B.
        scheduleRead();
      }
    };
    const off = onFileTreeEventFor(deviceId, changed);
    const offAlias = onDirectoryAliasChange(event => {
      if (event.remoteHostId === remoteHostId && event.deviceId === deviceId) changed(event);
    });
    return () => { disposed = true; silentRead.current = null; off(); offAlias(); };
  }, [workdir, remoteHostId, deviceId, contentCacheScope, fetchRemotePreview]);

  // A body reader and a template badge can share this cache. Only the last
  // reader leaving an unwatched scope should evict its contents.
  useEffect(() => {
    if (!workdir) return;
    readersByScope.set(contentCacheScope, (readersByScope.get(contentCacheScope) ?? 0) + 1);
    return () => {
      const remaining = readersByScope.get(contentCacheScope)! - 1;
      if (remaining > 0) {
        readersByScope.set(contentCacheScope, remaining);
        return;
      }
      readersByScope.delete(contentCacheScope);
      if (!hasFileTreeWatcher(workdir, remoteHostId, deviceId)) invalidateWorkdirCache(contentCacheScope);
    };
  }, [workdir, contentCacheScope, remoteHostId, deviceId]);

  const refresh = useCallback((options?: { preserveEditor?: boolean }) => {
    if (!relPath) return;
    invalidateCachedFile(contentCacheScope, relPath);
    if (options?.preserveEditor) {
      // A window can miss writes while unfocused. Recheck the open editor
      // through the same queue as watch events, even if it stayed visible.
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
    // contentCacheScope 必须进 deps:同 workdir 跨端点切换时闭包若滞留旧
    // scope,invalidate/写入会落进别的端点的缓存桶(串内容 + 反向覆写)。
  }, [contentCacheScope, workdir, relPath]);

  const setLocal = useCallback(
    (data: { content: string; size: number; mtimeMs: number; truncated: boolean; resolvedPath?: string }) => {
      if (!relPath) return;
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
    },
    [contentCacheScope, workdir, relPath],
  );

  let content = getVisibleFileContentState(state, workdir, relPath);
  if (visible && transfer?.scope === contentCacheScope && transfer.relPath === relPath
      && transfer.progress.requestId === transferObserver.current?.requestId) {
    // Keep the last complete copy playable while its replacement is in flight.
    content = content.kind === 'cached' ? { ...content, progress: transfer.progress } : transfer.progress;
  }
  return {
    content,
    autosaveReady: visible && !awaitingVerification,
    refresh,
    setLocal,
  };
}
