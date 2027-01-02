import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { readRemoteDeviceFile } from '../device-link/fileAccess';

import { app, ipcMain, BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import {
  createFile,
  createFolder,
  deleteEntry,
  listAllFiles,
  listDir,
  loadIgnoreMatcher,
  readFile,
  renameEntry,
  setFileBrowserCoreLoggerFactory,
  statEntry,
  writeFile,
} from '@cindy/file-browser-core';

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import { getRipgrepBinaryPath } from '../maker-host/runtime-configs.js';
import { remoteInvoke } from '../device-link/index.js';
import { downloadToFile, removeRemote } from '../device-link/mediaTransfer.desktop.js';
import { discardPeerAttachment, takePeerAttachment } from '../device-link/peerAttachmentStore.js';
import { parseRemoteAttachmentRef } from '../device-link/remoteAttachment.js';
import { getRemoteSshPool } from '../remote-ssh/index.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  fetchRemoteFileToCache,
  deviceSshCachePathIdentity,
  findStaleCached,
  isInsideCacheDir,
  putCachedContent,
  sweepCacheOnStartup,
  stageLocalFileToCache,
  cleanupOwnedUnpersistedStagedChatAttachments,
} from './remote-file-cache.js';
import {
  fetchChatFile,
  resolveChatHomePath,
  statChatFile,
  type ChatFileDeps,
  type ChatFileFetchArgs,
  type ChatHomeResolveArgs,
  buildDevicePathUrl,
} from './chat-file.js';
import { createChatFileStatHandler } from './chatFileStatCore.js';
import { createFileTransferProgressReporter, fileTransferRequestId } from './transfer-progress.js';
import { sshTarStream } from './sshDirectoryDownloadCore.js';
import { downloadChatEntry, type ChatDownloadDeps } from './chat-download.js';
import { isTransientDeviceExportStatusError } from './device-export-status-error.js';
import { makeSshAbsChunkExecutor, makeSshChunkExecutor } from './ssh-media.js';
import { getRemoteFileBrowser } from './remote-deps.js';
import { getRemoteWatchRegistry } from './remote-watch.js';
import { throwRemoteFsIpcError } from './remote.js';
import { watcherManager, type FileTreeEvent } from './watcher.js';
import type { HtmlPreviewArgs } from './html-preview.js';
import { sharedPreviewTarget } from './htmlPreviewDeviceCore.js';
import { registerHtmlPreviewIpc } from './html-preview-ipc.js';
import { statSshPreviewMetadata } from './html-preview-read.js';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { uploadChatFolder, type ChatFolderUploadArgs } from './chat-folder-transfer.js';
import { parseSharedTaskPeer } from '@cindy/device-link';

const log = createLogger('file-browser/ipc');

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const FILE_BROWSER_INVOKE = {
  FETCH_REMOTE: 'maker:file-browser:fetch-remote',
  READ_CACHED: 'maker:file-browser:read-cached',
  CACHE_PUT: 'maker:file-browser:cache-put',
  LIST_DIR: 'maker:file-browser:list-dir',
  LIST_ALL: 'maker:file-browser:list-all',
  READ_FILE: 'maker:file-browser:read-file',
  WRITE_FILE: 'maker:file-browser:write-file',
  CREATE_FILE: 'maker:file-browser:create-file',
  CREATE_FOLDER: 'maker:file-browser:create-folder',
  RENAME_ENTRY: 'maker:file-browser:rename-entry',
  DELETE_ENTRY: 'maker:file-browser:delete-entry',
  STAT: 'maker:file-browser:stat',
  START_WATCH: 'maker:file-browser:start-watch',
  STOP_WATCH: 'maker:file-browser:stop-watch',
  CHAT_FILE_FETCH: 'maker:chat-file:fetch',
  CHAT_FILE_STAT: 'maker:chat-file:stat',
  CHAT_FILE_RESOLVE_HOME: 'maker:chat-file:resolve-home',
  CHAT_FILE_DOWNLOAD: 'maker:chat-file:download',
  CHAT_FILE_CANCEL: 'maker:chat-file:cancel',
  CHAT_FOLDER_UPLOAD: 'maker:chat-folder:upload',
} as const;

export const FILE_BROWSER_PUSH = {
  EVENT: 'maker:file-browser:event',
  TRANSFER: 'maker:file-browser:transfer',
} as const;

interface RemoteRoutedArgs {
  remoteHostId?: string | null;
}

interface ListDirArgs extends RemoteRoutedArgs {
  includeIgnored?: boolean;
  workdir: string;
  relPath?: string;
  hideMetaFiles?: boolean;
  docMode?: boolean;
  showIgnoredDirs?: boolean;
}

interface ReadFileArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
}

interface WriteFileArgs extends RemoteRoutedArgs {
  expectedResolvedPath?: string;
  workdir: string;
  relPath: string;
  content: string;
}

interface MutateEntryArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
}

interface RenameEntryArgs extends RemoteRoutedArgs {
  workdir: string;
  fromRel: string;
  toRel: string;
}

interface StatArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
  canonicalDirectory?: boolean;
}

interface WatchArgs extends RemoteRoutedArgs {
  workdir: string;
  hideMetaFiles?: boolean;
  showIgnoredDirs?: boolean;
}

async function deviceOpInvoke<T>(
  deviceId: string,
  opArgs: Record<string, unknown>,
  signal?: AbortSignal,
  invokeOptions?: { background?: boolean },
): Promise<T> {
  const options =
    signal || invokeOptions?.background !== undefined
      ? {
          ...(signal ? { preSend: () => signal.throwIfAborted() } : {}),
          ...(invokeOptions?.background !== undefined ? { background: invokeOptions.background } : {}),
        }
      : undefined;
  const payload = options
    ? await remoteInvoke(deviceId, FILE_BROWSER_REMOTE_OP_CHANNEL, [opArgs], options)
    : await remoteInvoke(deviceId, FILE_BROWSER_REMOTE_OP_CHANNEL, [opArgs]);
  if (!payload.ok) {
    throw new Error(`[${payload.error.code}] ${payload.error.message}`);
  }
  return payload.result as T;
}

async function fetchRemoteBigFile(
  args: {
    workdir: string;
    relPath: string;
    size: number;
    mtimeMs: number;
    remoteHostId?: string | null;
    deviceId?: string | null;
    ssh?: { sessionId: string; remoteHostId: string; workdir: string };
    revalidate?: boolean;
  },
  onProgress: (received: number, total: number, phase?: 'upload' | 'download') => void,
  signal?: AbortSignal,
  sharedPreview?: { workdir: string; relPath: string },
): Promise<string> {
  if (!args.workdir || !args.relPath || !Number.isFinite(args.size)) {
    throw new Error('bad fetch-remote args');
  }
  if (args.deviceId) {
    const deviceId = args.deviceId;
    return fetchRemoteFileToCache(
      {
        ...(args.ssh
          ? deviceSshCachePathIdentity(deviceId, args.ssh, path.posix.join(args.workdir, args.relPath), args.workdir)
          : { transport: 'device', endpointId: deviceId, workdir: args.workdir, relPath: args.relPath }),
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      async (destPath, progress, transferSignal) => {
        const source = args.workdir.replace(/[\\/]$/, '') + '/' + args.relPath;
        const url =
          buildDevicePathUrl(source, args.ssh) +
          '&baseDir=' +
          encodeURIComponent(args.workdir) +
          '&maxBytes=' +
          Math.max(1, args.size);
        const fetched = await readRemoteDeviceFile(
          deviceId,
          url,
          remoteInvoke,
          args.ssh
            ? {
                cacheFirst: false,
                maxBytes: Math.max(1, args.size),
                signal: transferSignal,
                onProgress: progress,
              }
            : {
                cacheFirst: false,
                workdir: sharedPreview?.workdir ?? args.workdir,
                relPath: sharedPreview?.relPath ?? args.relPath,
                previewBaseDir: sharedPreview ? args.workdir : undefined,
                maxBytes: Math.max(1, args.size),
                fallback: async () => {
              progress(0, args.size);
              const start = await deviceOpInvoke<{
                ok: boolean;
                transferId?: string;
                message?: string;
              }>(deviceId, {
                op: 'exportFileStart',
                workdir: args.workdir,
                relPath: args.relPath,
                maxBytes: Math.max(1, args.size),
              });
              if (!start?.ok || !start.transferId) {
                throw new Error(start?.message ?? 'exportFileStart failed on remote device');
              }
              const deadline = Date.now() + 30 * 60_000;
              let key: string | null = null;
              let transientFails = 0;
              for (;;) {
                await new Promise((r) => setTimeout(r, 1500));
                if (transferSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
                if (Date.now() > deadline) throw new Error('remote upload timed out (30min)');
                let st: {
                  ok: boolean;
                  state?: string;
                  key?: string;
                  message?: string;
                  uploaded?: number;
                };
                try {
                  st = await deviceOpInvoke<{
                    ok: boolean;
                    state?: string;
                    key?: string;
                    message?: string;
                    uploaded?: number;
                  }>(deviceId, {
                    op: 'exportFileStatus',
                    workdir: args.workdir,
                    transferId: start.transferId,
                  });
                  transientFails = 0;
                } catch (err) {
                  const msg = String(err);
                  if (isTransientDeviceExportStatusError(err) && ++transientFails <= 20) {
                    log.debug('exportFileStatus transient failure, retrying', {
                      fails: transientFails,
                      msg,
                    });
                    continue;
                  }
                  throw err;
                }
                if (!st?.ok) throw new Error(st?.message ?? 'exportFileStatus failed');
                if (st.state === 'error') throw new Error(st.message ?? 'remote upload failed');
                if (st.state === 'done' && st.key) {
                  key = st.key;
                  break;
                }
                progress(Math.min(st.uploaded ?? 0, args.size), args.size, 'upload');
              }
              return { ossKey: key, size: args.size, mimeType: 'application/octet-stream' };
            },
            signal: transferSignal,
            onProgress: progress,
          },
        );
        if ('path' in fetched) {
          try {
            if (fetched.size !== args.size) throw new Error('REMOTE_FILE_CHANGED');
            await fsPromises.copyFile(fetched.path, destPath);
            progress(args.size, args.size, 'download');
            return;
          } finally {
            await fetched.dispose();
          }
        }
        if (fetched.inlineBase64 !== undefined) {
          const bytes = Buffer.from(fetched.inlineBase64, 'base64');
          if (bytes.length !== args.size) throw new Error('REMOTE_FILE_CHANGED');
          await fsPromises.writeFile(destPath, bytes);
          progress(args.size, args.size, 'download');
          return;
        }
        const res = { key: fetched.ossKey };
        try {
          await downloadToFile(res.key, destPath, undefined, (downloaded) => {
            progress(Math.min(downloaded, args.size), args.size, 'download');
          }, transferSignal);
          progress(args.size, args.size, 'download');
        } finally {
          void removeRemote(res.key);
        }
      },
      onProgress,
      signal,
      { revalidate: args.revalidate },
    );
  }
  if (args.remoteHostId) {
    const hostId = args.remoteHostId;
    const mgr = getRemoteFileBrowser();
    return fetchRemoteFileToCache(
      {
        transport: 'ssh',
        endpointId: hostId,
        workdir: args.workdir,
        relPath: args.relPath,
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      makeSshChunkExecutor(
        (h, method, params) => mgr.request(h, method, params as never) as never,
        hostId,
        args.workdir,
        args.relPath,
      ),
      onProgress,
      signal,
      { revalidate: args.revalidate },
    );
  }
  throw new Error('fetch-remote requires remoteHostId or deviceId');
}

async function fetchRemoteSshAbsFile(
  args: {
    remoteHostId: string;
    absPath: string;
    size: number;
    mtimeMs: number;
    baseDir?: string;
    revalidate?: boolean;
  },
  onProgress: (received: number, total: number, phase?: 'upload' | 'download') => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!args.remoteHostId || !args.absPath || !Number.isFinite(args.size)) {
    throw new Error('bad fetch-remote-ssh-abs args');
  }
  const mgr = getRemoteFileBrowser();
  return fetchRemoteFileToCache(
    {
      transport: 'ssh',
      endpointId: args.remoteHostId,
      workdir: args.baseDir ?? '',
      relPath: args.absPath,
      size: args.size,
      mtimeMs: args.mtimeMs,
    },
    makeSshAbsChunkExecutor(
      (h, method, params) => mgr.request(h, method, params as never) as never,
      args.remoteHostId,
      args.absPath,
      args.baseDir ? { baseDir: args.baseDir } : undefined,
    ),
    onProgress,
    signal,
    { revalidate: args.revalidate },
  );
}

async function fetchDeviceSshPreviewToCache(
  deviceId: string,
  ssh: { sessionId: string; remoteHostId: string; workdir: string },
  absPath: string,
  baseDir: string,
  signal?: AbortSignal,
): Promise<{ cachePath: string; size: number }> {
  const url = buildDevicePathUrl(absPath, ssh) + '&baseDir=' + encodeURIComponent(baseDir);
  const fetched = await readRemoteDeviceFile(deviceId, url, remoteInvoke, {
    cacheFirst: false,
    signal,
  });
  const identity = {
    ...deviceSshCachePathIdentity(deviceId, ssh, absPath, baseDir),
    size: fetched.size,
    mtimeMs: 0,
  };
  if ('path' in fetched || fetched.inlineBase64 !== undefined) {
    try {
      const cachePath = await fetchRemoteFileToCache(
        identity,
        async (dest) => {
          if ('path' in fetched) await fsPromises.copyFile(fetched.path, dest);
          else await fsPromises.writeFile(dest, Buffer.from(fetched.inlineBase64!, 'base64'));
        },
        () => {},
        signal,
        { revalidate: true },
      );
      return { cachePath, size: fetched.size };
    } finally {
      if ('path' in fetched) await fetched.dispose();
    }
  }
  let consumed = false;
  try {
    const cachePath = await fetchRemoteFileToCache(
      identity,
      async (dest, _progress, transferSignal) => {
        consumed = true;
        try {
          await downloadToFile(fetched.ossKey, dest, undefined, undefined, transferSignal);
        } finally {
          void removeRemote(fetched.ossKey);
        }
      },
      () => {},
      signal,
      { revalidate: true },
    );
    if (!consumed) void removeRemote(fetched.ossKey);
    return { cachePath, size: fetched.size };
  } catch (err) {
    if (!consumed) void removeRemote(fetched.ossKey);
    throw err;
  }
}

const chatTransfers = new Map<string, AbortController>();

function chatTransferKey(wc: WebContents, requestId: unknown): string | null {
  const id = fileTransferRequestId(requestId);
  return id ? `${wc.id}:${id}` : null;
}

function beginChatTransfer(wc: WebContents, requestId: unknown) {
  const abort = new AbortController();
  const key = chatTransferKey(wc, requestId);
  const onGone = () => abort.abort();
  const dispose = subscribeWebContentsEvents(wc,
    ['destroyed', onGone, 'once'],
    ['render-process-gone', onGone, 'once'],
  );
  if (key) chatTransfers.set(key, abort);
  return {
    signal: abort.signal,
    end: () => {
      if (key && chatTransfers.get(key) === abort) chatTransfers.delete(key);
      dispose();
    },
  };
}

export interface FileBrowserTreeIpcOptions {
  readonly hostClientMode?: boolean;
}

const DEVICE_FIRST_TREE_CHANNELS: ReadonlySet<string> = new Set([
  FILE_BROWSER_INVOKE.FETCH_REMOTE,
  FILE_BROWSER_INVOKE.CACHE_PUT,
]);

function routesToDesktopSsh(channel: string, args: unknown): boolean {
  const routed = args as { remoteHostId?: unknown; deviceId?: unknown } | null | undefined;
  if (!routed?.remoteHostId) return false;
  return !(DEVICE_FIRST_TREE_CHANNELS.has(channel) && routed.deviceId);
}

function admitTreeRequest<A>(
  options: FileBrowserTreeIpcOptions,
  channel: string,
  listener: (event: IpcMainInvokeEvent, args: A) => unknown,
): (event: IpcMainInvokeEvent, args: A) => unknown {
  return async (event, args) => {
    assertTrustedAppRendererEvent(event);
    if (options.hostClientMode === true && routesToDesktopSsh(channel, args)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', `Capability ${channel} over SSH is not supported in host client mode`);
    }
    return listener(event, args);
  };
}

export function registerFileBrowserIpc(): void {
  setFileBrowserCoreLoggerFactory(createLogger);
  const prefetchedDeviceSsh = new WeakMap<
    HtmlPreviewArgs,
    Map<string, { cachePath: string; size: number; reuseOnNextStat: boolean }>
  >();
  registerHtmlPreviewIpc({
    cached: (args, root, relPath) => {
      if (args.origin.kind === 'local') return Promise.resolve(null);
      if (args.origin.kind === 'device' && args.origin.ssh) {
        if (prefetchedDeviceSsh.get(args)?.has(relPath)) return Promise.resolve(null);
        return findStaleCached(deviceSshCachePathIdentity(
          args.origin.deviceId, { ...args.origin.ssh, workdir: args.workdir },
          path.posix.join(root, relPath), root,
        ));
      }
      if (args.origin.kind === 'ssh' && !toWorkdirRel(args.workdir, path.posix.resolve(args.absPath))) {
        return findStaleCached({
          transport: 'ssh',
          endpointId: args.origin.remoteHostId,
          workdir: root,
          relPath: path.posix.join(root, relPath),
        });
      }
      return findStaleCached({
        transport: args.origin.kind,
        endpointId: args.origin.kind === 'device' ? args.origin.deviceId : args.origin.remoteHostId,
        workdir: root,
        relPath,
      });
    },
    stat: async (args, root, relPath, signal) => {
      signal?.throwIfAborted();
      if (args.origin.kind === 'device') {
        if (args.origin.ssh) {
          let map = prefetchedDeviceSsh.get(args);
          const existing = map?.get(relPath);
          if (existing?.reuseOnNextStat) {
            existing.reuseOnNextStat = false;
            return { relPath, type: 'file' as const, size: existing.size, mtimeMs: 0 };
          }
          const fetched = await fetchDeviceSshPreviewToCache(
            args.origin.deviceId,
            { ...args.origin.ssh, workdir: args.workdir },
            path.posix.join(root, relPath),
            root,
            signal,
          );
          if (!map) {
            map = new Map();
            prefetchedDeviceSsh.set(args, map);
          }
          map.set(relPath, { ...fetched, reuseOnNextStat: true });
          return { relPath, type: 'file' as const, size: fetched.size, mtimeMs: 0 };
        }
        const target = sharedPreviewTarget(args, root, relPath);
        const metadata = await deviceOpInvoke<import('@cindy/file-browser-core').FileStat>(args.origin.deviceId, {
          op: 'stat', ...(target ?? { workdir: root, relPath }),
        }, signal);
        if (!target) return metadata;
        if (metadata.relPath !== target.relPath) throw new Error('NOT_FOUND');
        return { ...metadata, relPath };
      }
      return statSshPreviewMetadata(getRemoteFileBrowser(), args, root, relPath, signal);
    },
    read: async (args, root, entry, signal) => {
      if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
      if (args.origin.kind === 'device' && args.origin.ssh) {
        const map = prefetchedDeviceSsh.get(args);
        const prefetched = map?.get(entry.relPath);
        if (prefetched) {
          map!.delete(entry.relPath);
          return prefetched.cachePath;
        }
        const fetched = await fetchDeviceSshPreviewToCache(
          args.origin.deviceId,
          { ...args.origin.ssh, workdir: args.workdir },
          path.posix.join(root, entry.relPath),
          root,
          signal,
        );
        if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
        return fetched.cachePath;
      }
      if (args.origin.kind === 'ssh' && !toWorkdirRel(args.workdir, path.posix.resolve(args.absPath))) {
        const result = await fetchRemoteSshAbsFile(
          {
            remoteHostId: args.origin.remoteHostId,
            absPath: path.posix.join(root, entry.relPath),
            size: entry.size,
            mtimeMs: entry.mtimeMs,
            baseDir: root,
            revalidate: true,
          },
          () => {},
          signal,
        );
        if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
        return result;
      }
      const result = await fetchRemoteBigFile(
        {
          workdir: root,
          relPath: entry.relPath,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          revalidate: true,
          deviceId: args.origin.kind === 'device' ? args.origin.deviceId : undefined,
          remoteHostId: args.origin.kind === 'ssh' ? args.origin.remoteHostId : undefined,
        },
        () => {},
        signal,
        sharedPreviewTarget(args, root, entry.relPath),
      );
      if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
      return result;
    },
  });

  const chatFileDeps: ChatFileDeps = {
    sshStat: (hostId, workdir, relPath) =>
      getRemoteFileBrowser().request(hostId, 'stat', { workdir, relPath }) as Promise<{
        type: 'file' | 'directory';
        size: number;
        mtimeMs: number;
      }>,
    sshStatAbs: (hostId, absPath) =>
      getRemoteFileBrowser().request(hostId, 'statAbs', { absPath }),
    deviceStat: (deviceId, workdir, relPath) =>
      deviceOpInvoke<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>(deviceId, {
        op: 'stat',
        workdir,
        relPath,
      }),
    fetchBigFile: fetchRemoteBigFile,
    fetchSshAbsFile: fetchRemoteSshAbsFile,
    deviceMediaFetch: async (deviceId, url, signal, onProgress) => {
      return readRemoteDeviceFile(deviceId, url, remoteInvoke, { cacheFirst: false, signal, onProgress, yieldsToReads: true });
    },
    downloadToFile,
    removeRemote: (key) => void removeRemote(key),
    fetchToCache: fetchRemoteFileToCache,
    findStale: findStaleCached,
  };
  ipcMain.handle(FILE_BROWSER_INVOKE.CHAT_FILE_FETCH, async (event, args: ChatFileFetchArgs) => {
    assertTrustedAppRendererEvent(event);
    const wc = event.sender;
    const transfer = beginChatTransfer(wc, args?.requestId);
    const onProgress = createFileTransferProgressReporter(
      { workdir: args?.workdir ?? '', relPath: args?.absPath ?? '', requestId: args?.requestId },
      (progress) => {
        if (!wc.isDestroyed()) wc.send(FILE_BROWSER_PUSH.TRANSFER, progress);
      },
    );
    const result = await fetchChatFile(args, onProgress, chatFileDeps, transfer.signal).finally(
      transfer.end,
    );
    if (!result.ok) {
      log.warn('chat-file fetch failed', {
        code: result.code,
        absPath: args?.absPath,
        message: result.message,
      });
    }
    return result;
  });

  const chatDownloadDeps: ChatDownloadDeps = {
    sshStat: chatFileDeps.sshStat,
    sshStatAbs: chatFileDeps.sshStatAbs,
    deviceStat: chatFileDeps.deviceStat,
    downloadsDir: () => app.getPath('downloads'),
    fetchFile: (args, onProgress, signal) => fetchChatFile(args, onProgress, chatFileDeps, signal),
    deviceOp: deviceOpInvoke,
    receivePart: async (deviceId, part, destination, onProgress, signal) => {
      const ref = parseRemoteAttachmentRef(part.ref);
      if (!ref || ref.size !== part.size || ref.sha256 !== part.sha256) {
        throw new Error('invalid exported part');
      }
      if (ref.peer) {
        await takePeerAttachment(deviceId, ref.peer, destination);
        onProgress(part.size);
        return;
      }
      try {
        await downloadToFile(
          ref.ossKey,
          destination,
          { size: part.size, sha256: part.sha256 },
          onProgress,
          signal,
        );
      } finally {
        void removeRemote(ref.ossKey);
      }
    },
    discardPart: async (deviceId, part) => {
      const ref = parseRemoteAttachmentRef(part.ref);
      if (!ref) return;
      if (ref.peer) await discardPeerAttachment(deviceId, ref.peer);
      else await removeRemote(ref.ossKey);
    },
    sshTar: async (hostId, absDir, signal) => {
      const { archiveRoot } = await getRemoteFileBrowser().request(hostId, 'statAbs', {
        absPath: absDir, directoryArchive: true,
      });
      signal?.throwIfAborted();
      if (!archiveRoot || !path.posix.isAbsolute(archiveRoot)) {
        throw new Error('FORBIDDEN: directory archive was not authorized');
      }
      const host = getRemoteSshPool().get(hostId);
      if (!host) throw new Error(`remote host not found in pool: ${hostId}`);
      const script = 'cd -P -- "$1" && [ "$PWD" = "$1" ] && unset TAR_OPTIONS && COPYFILE_DISABLE=1 exec tar -cf - .';
      const handle = await host.execStream(`sh -c ${shq(script)} sh ${shq(archiveRoot)}`, {
        timeoutMs: 30_000,
        signal,
      });
      return sshTarStream(handle);
    },
  };
  ipcMain.handle(
    FILE_BROWSER_INVOKE.CHAT_FILE_DOWNLOAD,
    async (event, args: ChatFileFetchArgs & { requestId?: unknown }) => {
      assertTrustedAppRendererEvent(event);
      const wc = event.sender;
      const transfer = beginChatTransfer(wc, args?.requestId);
      const onProgress = createFileTransferProgressReporter(
        { workdir: args?.workdir ?? '', relPath: args?.absPath ?? '', requestId: args?.requestId },
        (progress) => {
          if (!wc.isDestroyed()) wc.send(FILE_BROWSER_PUSH.TRANSFER, progress);
        },
      );
      const result = await downloadChatEntry(
        args,
        onProgress,
        chatDownloadDeps,
        transfer.signal,
      ).finally(transfer.end);
      if (!result.ok) {
        log.warn('chat-file download failed', {
          code: result.code,
          absPath: args?.absPath,
          message: result.message,
        });
      }
      return result;
    },
  );

  ipcMain.handle(FILE_BROWSER_INVOKE.CHAT_FILE_CANCEL, (event, requestId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const key = chatTransferKey(event.sender, requestId);
    if (key) chatTransfers.get(key)?.abort();
  });

  ipcMain.handle(FILE_BROWSER_INVOKE.CHAT_FOLDER_UPLOAD, async (event, args: ChatFolderUploadArgs) => {
    assertTrustedAppRendererEvent(event);
    const owner = activeOwnerScopeKey();
    const ownerId = getActiveAppSession().dataOwnerId;
    const transfer = beginChatTransfer(event.sender, args?.requestId);
    const assertCurrent = () => {
      assertTrustedAppRendererEvent(event);
      if (event.sender.isDestroyed() || isAppSessionBoundaryPending() ||
          owner !== activeOwnerScopeKey()) throw new Error('CANCELLED');
    };
    const progress = createFileTransferProgressReporter({
      workdir: '', relPath: args?.sourcePath ?? '', requestId: args?.requestId,
    }, value => {
      if (!event.sender.isDestroyed()) event.sender.send(FILE_BROWSER_PUSH.TRANSFER, value);
    });
    try {
      if (!ownerId || !fileTransferRequestId(args?.requestId) || !args?.deviceId ||
          parseSharedTaskPeer(args.deviceId)) throw new Error('REMOTE_UNSUPPORTED');
      const prepared = await uploadChatFolder(args, {
        tempRoot: () => app.getPath('temp'), assertCurrent,
        stage: params => stageLocalFileToCache({ ...params, ownerId }),
        discard: filePath => cleanupOwnedUnpersistedStagedChatAttachments({ ownerId, filePaths: [filePath] }),
        op: (deviceId, request) => deviceOpInvoke(deviceId, request),
      }, progress, transfer.signal);
      return { ok: true as const, ...prepared };
    } catch (error) {
      return { ok: false as const, code: String(error).includes('REMOTE_UNSUPPORTED')
        ? 'REMOTE_UNSUPPORTED' as const : 'TRANSFER_FAILED' as const };
    } finally {
      transfer.end();
    }
  });

  const chatStat = createChatFileStatHandler(
    () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey(),
    onAppSessionInvalidated,
    (args, signal) => statChatFile(args, {
      ...chatFileDeps,
      deviceStat: (deviceId, workdir, relPath) => deviceOpInvoke(
        deviceId, { op: 'stat', workdir, relPath }, signal, { background: true },
      ),
    }).catch((err) => {
      log.warn('chat-file stat failed', { absPath: args?.absPath, error: String(err) });
      return 'unknown' as const;
    }),
  );
  ipcMain.handle(FILE_BROWSER_INVOKE.CHAT_FILE_STAT, (event, args: ChatFileFetchArgs) => {
    assertTrustedAppRendererEvent(event);
    return chatStat(args);
  });

  ipcMain.handle(
    FILE_BROWSER_INVOKE.CHAT_FILE_RESOLVE_HOME,
    async (event, args: ChatHomeResolveArgs) => {
      assertTrustedAppRendererEvent(event);
      return resolveChatHomePath(args, chatFileDeps);
    },
  );
  registerFileBrowserTreeIpc();
}

export function registerFileBrowserTreeIpc(options: FileBrowserTreeIpcOptions = {}): void {
  setFileBrowserCoreLoggerFactory(createLogger);
  void sweepCacheOnStartup();

  ipcMain.handle(
    FILE_BROWSER_INVOKE.FETCH_REMOTE,
    admitTreeRequest(options, FILE_BROWSER_INVOKE.FETCH_REMOTE, async (
      event,
      args: {
        workdir: string;
        relPath: string;
        size: number;
        mtimeMs: number;
        remoteHostId?: string | null;
        deviceId?: string | null;
        requestId?: string;
      },
    ) => {
      const wc = event.sender;
      const onProgress = createFileTransferProgressReporter(args, (progress) => {
        if (!wc.isDestroyed()) wc.send(FILE_BROWSER_PUSH.TRANSFER, progress);
      });
      try {
        const cachePath = await fetchRemoteBigFile(args, onProgress);
        return { ok: true as const, cachePath, stale: false };
      } catch (err) {
        if (String(err).includes('FILE_PEER_CANCELLED'))
          return { ok: false as const, message: String(err) };
        const transport = args.deviceId ? ('device' as const) : ('ssh' as const);
        const endpointId = args.deviceId ?? args.remoteHostId ?? '';
        if (endpointId) {
          const stalePath = await findStaleCached({
            transport,
            endpointId,
            workdir: args.workdir,
            relPath: args.relPath,
          }).catch(() => null);
          if (stalePath) {
            log.info('fetch-remote failed, serving stale cache', { relPath: args.relPath });
            return { ok: true as const, cachePath: stalePath, stale: true };
          }
        }
        log.warn('fetch-remote failed', { args: { ...args }, error: String(err) });
        return { ok: false as const, message: String(err) };
      }
    }),
  );

  ipcMain.handle(
    FILE_BROWSER_INVOKE.CACHE_PUT,
    admitTreeRequest(options, FILE_BROWSER_INVOKE.CACHE_PUT, async (
      _event,
      args: {
        workdir: string;
        relPath: string;
        size: number;
        mtimeMs: number;
        content: string;
        remoteHostId?: string | null;
        deviceId?: string | null;
      },
    ) => {
      const endpointId = args?.deviceId ?? args?.remoteHostId;
      if (!endpointId || !args.workdir || !args.relPath) return { ok: false as const };
      if (typeof args.content !== 'string' || args.content.length > 2_621_440) {
        return { ok: false as const };
      }
      await putCachedContent(
        {
          transport: args.deviceId ? 'device' : 'ssh',
          endpointId,
          workdir: args.workdir,
          relPath: args.relPath,
          size: args.size,
          mtimeMs: args.mtimeMs,
        },
        args.content,
      );
      return { ok: true as const };
    }),
  );

  ipcMain.handle(FILE_BROWSER_INVOKE.READ_CACHED, admitTreeRequest(options, FILE_BROWSER_INVOKE.READ_CACHED, async (_event, args: { cachePath: string }) => {
    if (!args?.cachePath || !isInsideCacheDir(args.cachePath)) {
      return { ok: false as const, message: 'path outside cache dir' };
    }
    try {
      const st = await fsPromises.stat(args.cachePath);
      const CAP = 32 * 1024 * 1024;
      const handle = await fsPromises.open(args.cachePath, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, CAP));
        let filled = 0;
        while (filled < buf.length) {
          const { bytesRead } = await handle.read(buf, filled, buf.length - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (buf.subarray(0, Math.min(filled, 4096)).includes(0)) {
          return { ok: true as const, kind: 'binary' as const };
        }
        return {
          ok: true as const,
          kind: 'text' as const,
          content: buf.subarray(0, filled).toString('utf8'),
          truncated: st.size > CAP,
        };
      } finally {
        await handle.close();
      }
    } catch (err) {
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.LIST_DIR, admitTreeRequest(options, FILE_BROWSER_INVOKE.LIST_DIR, async (_event, args: ListDirArgs) => {
    if (args.remoteHostId) {
      try {
        const { entries } = await getRemoteFileBrowser().request(args.remoteHostId, 'listDir', {
          workdir: args.workdir,
          relPath: args.relPath ?? '',
          hideMetaFiles: args.hideMetaFiles ?? true,
          docMode: args.docMode,
          includeIgnored: args.includeIgnored,
          showIgnoredDirs: args.showIgnoredDirs === true,
        });
        return entries;
      } catch (err) {
        log.warn('remote list-dir failed', { hostId: args.remoteHostId, error: String(err) });
        throwRemoteFsIpcError(err);
      }
    }
    const matcher =
      args.includeIgnored === true
        ? null
        : await loadIgnoreMatcher(args.workdir, {
            hideMetaFiles: args.hideMetaFiles ?? true,
            honorVcsIgnore: false,
            showIgnoredDirs: args.showIgnoredDirs === true,
          });
    return listDir(args.workdir, args.relPath ?? '', matcher, {
      docMode: args.includeIgnored === true ? false : args.docMode,
    });
  }));

  ipcMain.handle(
    FILE_BROWSER_INVOKE.LIST_ALL,
    admitTreeRequest(options, FILE_BROWSER_INVOKE.LIST_ALL, async (_event, args: { workdir: string; cap?: number } & RemoteRoutedArgs) => {
      if (args.remoteHostId) {
        try {
          return await getRemoteFileBrowser().request(args.remoteHostId, 'listAllFiles', {
            workdir: args.workdir,
            cap: args.cap,
          });
        } catch (err) {
          log.warn('remote list-all failed', { hostId: args.remoteHostId, error: String(err) });
          const code = (err as Error & { code?: string }).code;
          return {
            files: [] as string[],
            truncated: false,
            elapsedMs: 0,
            error: code === 'RG_UNAVAILABLE' ? 'RG_UNAVAILABLE' : String(err),
          };
        }
      }
      try {
        const rgPath = getRipgrepBinaryPath();
        return await listAllFiles({ workdir: args.workdir, rgPath, cap: args.cap });
      } catch (err) {
        log.warn('list-all failed', { workdir: args.workdir, error: String(err) });
        return {
          files: [] as string[],
          truncated: false,
          elapsedMs: 0,
          error: String(err),
        };
      }
    }),
  );

  ipcMain.handle(FILE_BROWSER_INVOKE.READ_FILE, admitTreeRequest(options, FILE_BROWSER_INVOKE.READ_FILE, async (_event, args: ReadFileArgs) => {
    try {
      const data = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'readFile', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await readFile(args.workdir, args.relPath);
      return { ok: true as const, data };
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'BINARY_FILE') {
        return { ok: false as const, code: 'BINARY_FILE' as const };
      }
      log.warn('read-file failed', { args, error: String(err) });
      return {
        ok: false as const,
        code: 'READ_FAILED' as const,
        message: String(err),
      };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.STAT, admitTreeRequest(options, FILE_BROWSER_INVOKE.STAT, async (_event, args: StatArgs) => {
    if (args.remoteHostId) {
      try {
        return await getRemoteFileBrowser().request(args.remoteHostId, 'stat', {
          workdir: args.workdir,
          relPath: args.relPath,
        });
      } catch (err) {
        throwRemoteFsIpcError(err);
      }
    }
    if (args.canonicalDirectory === true && args.relPath === '' && path.isAbsolute(args.workdir)) {
      const resolvedPath = await fsPromises.realpath(args.workdir);
      const stat = await fsPromises.stat(resolvedPath);
      if (!stat.isDirectory()) throwIpcError('PRECONDITION_FAILED', 'Workdir is not a directory');
      return { relPath: '', type: 'directory' as const, size: 0, mtimeMs: stat.mtimeMs, resolvedPath };
    }
    return statEntry(args.workdir, args.relPath);
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.WRITE_FILE, admitTreeRequest(options, FILE_BROWSER_INVOKE.WRITE_FILE, async (_event, args: WriteFileArgs) => {
    try {
      const result = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'writeFile', {
            workdir: args.workdir,
            relPath: args.relPath,
            content: args.content,
            expectedResolvedPath: args.expectedResolvedPath,
          })
        : await trackManualTeammateWrite(
            {
              path: typeof args.workdir === 'string' ? path.resolve(args.workdir, args.relPath ?? '') : null,
              crossProcess: options.hostClientMode === true,
            },
            () => writeFile(args.workdir, args.relPath, args.content, args.expectedResolvedPath, undefined, { preserveAccessAcl: true }),
          );
      return { ok: true as const, ...result };
    } catch (err) {
      if (args.remoteHostId || !(err instanceof Error && 'aclFailureLogged' in err && err.aclFailureLogged === true)) {
        log.warn('write-file failed', { relPath: args.relPath, error: String(err) });
      }
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.CREATE_FILE, admitTreeRequest(options, FILE_BROWSER_INVOKE.CREATE_FILE, async (_event, args: MutateEntryArgs) => {
    try {
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'createFile', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await trackManualTeammateWrite(
            {
              path: typeof args.workdir === 'string' ? path.resolve(args.workdir, args.relPath ?? '') : null,
              crossProcess: options.hostClientMode === true,
            },
            () => createFile(args.workdir, args.relPath),
          );
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('create-file failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.CREATE_FOLDER, admitTreeRequest(options, FILE_BROWSER_INVOKE.CREATE_FOLDER, async (_event, args: MutateEntryArgs) => {
    try {
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'createFolder', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await trackManualTeammateWrite(
            {
              path: typeof args.workdir === 'string' ? path.resolve(args.workdir, args.relPath ?? '') : null,
              crossProcess: options.hostClientMode === true,
            },
            () => createFolder(args.workdir, args.relPath),
          );
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('create-folder failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.RENAME_ENTRY, admitTreeRequest(options, FILE_BROWSER_INVOKE.RENAME_ENTRY, async (_event, args: RenameEntryArgs) => {
    try {
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'renameEntry', {
            workdir: args.workdir,
            fromRel: args.fromRel,
            toRel: args.toRel,
          })
        : await trackManualTeammateWrite(
            {
              paths: typeof args.workdir === 'string'
                ? [path.resolve(args.workdir, args.fromRel ?? ''), path.resolve(args.workdir, args.toRel ?? '')]
                : [],
              crossProcess: options.hostClientMode === true,
            },
            () => renameEntry(args.workdir, args.fromRel, args.toRel),
          );
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('rename-entry failed', {
        fromRel: args.fromRel,
        toRel: args.toRel,
        error: String(err),
      });
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.DELETE_ENTRY, admitTreeRequest(options, FILE_BROWSER_INVOKE.DELETE_ENTRY, async (_event, args: MutateEntryArgs) => {
    try {
      if (args.remoteHostId) {
        await getRemoteFileBrowser().request(args.remoteHostId, 'deleteEntry', {
          workdir: args.workdir,
          relPath: args.relPath,
        });
      } else {
        await trackManualTeammateWrite(
          {
            path: typeof args.workdir === 'string' ? path.resolve(args.workdir, args.relPath ?? '') : null,
            crossProcess: options.hostClientMode === true,
          },
          () => deleteEntry(args.workdir, args.relPath),
        );
      }
      return { ok: true as const };
    } catch (err) {
      log.warn('delete-entry failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: String(err) };
    }
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.START_WATCH, admitTreeRequest(options, FILE_BROWSER_INVOKE.START_WATCH, async (event, args: WatchArgs) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('no window for sender');
    if (args.remoteHostId) {
      try {
        await getRemoteWatchRegistry(getRemoteFileBrowser()).start(
          window,
          args.remoteHostId,
          args.workdir,
          { hideMetaFiles: args.hideMetaFiles ?? true, showIgnoredDirs: args.showIgnoredDirs === true },
          (fsEvent) => {
            if (window.isDestroyed()) return;
            window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
          },
        );
      } catch (err) {
        log.warn('remote start-watch failed', { hostId: args.remoteHostId, error: String(err) });
      }
      return { ok: true };
    }
    await watcherManager.start(
      window,
      args.workdir,
      { hideMetaFiles: args.hideMetaFiles ?? true, showIgnoredDirs: args.showIgnoredDirs === true },
      (fsEvent: FileTreeEvent) => {
        if (window.isDestroyed()) return;
        window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
      },
    );
    return { ok: true };
  }));

  ipcMain.handle(FILE_BROWSER_INVOKE.STOP_WATCH, admitTreeRequest(options, FILE_BROWSER_INVOKE.STOP_WATCH, async (event, args: WatchArgs) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return { ok: true };
    if (args.remoteHostId) {
      await getRemoteWatchRegistry(getRemoteFileBrowser()).stop(
        window.id,
        args.remoteHostId,
        args.workdir,
      );
      return { ok: true };
    }
    await watcherManager.stop(window.id, args.workdir);
    return { ok: true };
  }));

  log.info('file-browser IPC registered');
}

export type { DirEntry, FileReadResult, FileStat } from '@cindy/file-browser-core';
export type { FileTreeEvent, FileTreeEventType } from './watcher.js';
