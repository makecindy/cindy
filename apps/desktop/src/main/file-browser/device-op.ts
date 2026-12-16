import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { ipcMain } from 'electron';
import { eq, inArray, isNotNull, and } from 'drizzle-orm';
import {
  isDirectoryArchiveAllowed,
  statEntry,
  type SearchEvent,
  type SearchMatch,
} from '@cindy/file-browser-core';
import {
  FILE_BROWSER_EVENT_CHANNEL,
  FILE_BROWSER_REMOTE_OP_CHANNEL,
  parseFsWatchTopic,
  type PushOwnerStamp,
} from '@cindy/device-link';
import { REVEALABLE_IGNORE_DIR_NAMES } from '../../shared/ignoreNames';
import { FileServiceRpcError, WorkdirWatchManager } from '@cindy/remote-file-service';
import type { FsRpcMethods } from '@cindy/remote-file-service/protocol';

import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import {
  checkRemoteWorkingDir,
  type RemoteWorkingDirCheckResult,
} from '../device-link/remote-workdir-guard.js';
import { uploadLocalFile } from '../device-link/mediaTransfer.desktop.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { agentNetMediaCacheScope } from '../device-link/agentNetMediaRouting.js';
import { resolveCompatMp4ForFile } from '../device-link/videoCompatCacheCore.js';
import {
  createExportUploadCoordinator,
  startCoordinatedExportJob,
  type ExportJobState,
} from './exportUploadCacheCore.js';
import { pushToTopicSubscribers } from '../device-link/dispatch.desktop.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import * as subscriptions from '../device-link/subscriptions.js';
import { getRipgrepBinaryPath } from '../maker-host/runtime-configs.js';
import { getRemoteFileBrowser } from './remote-deps.js';
import {
  createDirExportDeps,
  getDirExportStatus,
  startDirExport,
  type DirExportDeps,
} from './dir-export.js';
import {
  badRemoteOp,
  createFileBrowserRemoteOpHandler,
  encodeReadFileResult,
  SEARCH_COLLECT_MAX_MATCHES,
  SEARCH_COLLECT_TIMEOUT_MS,
  type RemoteOpArgs,
  type WorkdirExecution,
} from './deviceOpCore.js';

const log = createLogger('file-browser/device-op');

async function resolveWorkdirExecution(
  workdir: string,
  localProbe: RemoteWorkingDirCheckResult,
): Promise<WorkdirExecution> {
  const isLocalDir = localProbe.allowed;
  const normalizedWorkdir = normalizeWorkingDirForStorage(workdir);
  if (!normalizedWorkdir) return { kind: 'local' };
  const expandedWorkdir =
    localProbe.allowed && localProbe.workingDir
      ? normalizeWorkingDirForStorage(localProbe.workingDir)
      : null;
  const lookupDirs =
    expandedWorkdir && expandedWorkdir !== normalizedWorkdir
      ? [normalizedWorkdir, expandedWorkdir]
      : [normalizedWorkdir];
  let sshHosts: string[] = [];
  try {
    const db = getDbClient().drizzle;
    const workdirCondition =
      lookupDirs.length === 1
        ? eq(sessions.workingDir, normalizedWorkdir)
        : inArray(sessions.workingDir, lookupDirs);
    const rows = await db
      .selectDistinct({ remoteHostId: sessions.remoteHostId })
      .from(sessions)
      .where(and(workdirCondition, isNotNull(sessions.remoteHostId)));
    sshHosts = rows.map((r) => r.remoteHostId).filter((h): h is string => !!h);
  } catch (err) {
    log.warn('workdir execution lookup failed', { error: String(err) });
    if (
      !localProbe.allowed &&
      (localProbe.reason === 'timeout' || localProbe.reason === 'unavailable')
    ) {
      return { kind: 'unavailable', reason: localProbe.reason };
    }
    return { kind: 'local' };
  }
  if (isLocalDir && sshHosts.length > 0) {
    return {
      kind: 'ambiguous',
      reason: `workdir exists locally and belongs to SSH session(s) [${sshHosts.join(', ')}]`,
    };
  }
  if (sshHosts.length > 1) {
    return {
      kind: 'ambiguous',
      reason: `workdir belongs to multiple SSH hosts [${sshHosts.join(', ')}]`,
    };
  }
  if (isLocalDir) return { kind: 'local' };
  if (sshHosts.length === 1) return { kind: 'ssh', hostId: sshHosts[0] };
  if (
    !localProbe.allowed &&
    (localProbe.reason === 'timeout' || localProbe.reason === 'unavailable')
  ) {
    return { kind: 'unavailable', reason: localProbe.reason };
  }
  return { kind: 'local' };
}

const bad = badRemoteOp;

const exportJobs = new Map<string, ExportJobState>();
const exportUploadCoordinator = createExportUploadCoordinator<ExportJobState>();
let dirExportDeps: DirExportDeps | undefined;

const EXPORT_JOB_LINGER_MS = 10 * 60 * 1000;

function setExportJobTerminal(transferId: string, job: ExportJobState): void {
  exportJobs.set(transferId, job);
  const timer = setTimeout(() => exportJobs.delete(transferId), EXPORT_JOB_LINGER_MS);
  timer.unref?.();
}

async function sshSearchCollect(
  hostId: string,
  q: { workdir: string; query: string; caseSensitive: boolean; maxMatches: number },
  gate?: { beforeSend: () => void | Promise<void> },
): Promise<{
  matches: SearchMatch[];
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}> {
  const mgr = getRemoteFileBrowser();
  const matches: SearchMatch[] = [];
  return await new Promise((resolve, reject) => {
    let settled = false;
    let searchId: string | null = null;
    const buffered: SearchEvent[] = [];
    const finish = (payload: {
      truncated: boolean;
      totalMatches: number;
      totalFiles: number;
    }): void => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve({ matches, ...payload });
    };
    const consume = (data: SearchEvent): void => {
      if (settled) return;
      if (data.type === 'match') {
        matches.push(data);
      } else if (data.type === 'end') {
        finish({
          truncated: data.truncated,
          totalMatches: data.totalMatches,
          totalFiles: data.totalFiles,
        });
      } else {
        settled = true;
        off();
        clearTimeout(timer);
        reject(new Error(data.message));
      }
    };
    const off = mgr.onHostEvent(hostId, (evt) => {
      if (evt.event !== 'search') return;
      const data = evt.data as SearchEvent;
      if (searchId === null) {
        buffered.push(data);
        return;
      }
      if (data.searchId !== searchId) return;
      consume(data);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      off();
      if (searchId) void mgr.request(hostId, 'searchCancel', { searchId }).catch(() => undefined);
      resolve({ matches, truncated: true, totalMatches: matches.length, totalFiles: 0 });
    }, SEARCH_COLLECT_TIMEOUT_MS);
    timer.unref?.();
    void (
      gate ? mgr.request(hostId, 'searchStart', q, gate) : mgr.request(hostId, 'searchStart', q)
    )
      .then((r) => {
        searchId = r.searchId;
        for (const data of buffered) {
          if (settled) break;
          if (data.searchId === searchId) consume(data);
        }
        buffered.length = 0;
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        off();
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

async function executeDesktopSshRemoteOp(params: {
  hostId: string;
  args: RemoteOpArgs;
  writeContent: string | undefined;
  gate?: { beforeSend: () => void | Promise<void> };
}): Promise<unknown> {
  const { hostId, args, writeContent, gate } = params;
  const workdir = args.workdir;
  const mgr = getRemoteFileBrowser();
  const request = <M extends keyof FsRpcMethods>(method: M, reqParams: FsRpcMethods[M]['params']) =>
    gate ? mgr.request(hostId, method, reqParams, gate) : mgr.request(hostId, method, reqParams);
  switch (args.op) {
    case 'listDir': {
      const { entries } = await request('listDir', {
        workdir,
        relPath: args.relPath ?? '',
        hideMetaFiles: args.hideMetaFiles ?? true,
        docMode: args.docMode,
        showIgnoredDirs: args.showIgnoredDirs === true,
        includeIgnored: args.includeIgnored,
        maxEntries: args.maxEntries,
      });
      return entries;
    }
    case 'readFile': {
      try {
        const data = await request('readFile', {
          workdir,
          relPath: args.relPath ?? '',
        });
        return await encodeReadFileResult(data, args.acceptGzip);
      } catch (err) {
        const code = (err as Error & { code?: string }).code;
        if (code === 'BINARY_FILE') return { ok: false as const, code: 'BINARY_FILE' as const };
        return { ok: false as const, code: 'READ_FAILED' as const, message: String(err) };
      }
    }
    case 'stat':
      return request('stat', { workdir, relPath: args.relPath ?? '' });
    case 'writeFile': {
      try {
        const r = await request('writeFile', {
          workdir,
          relPath: args.relPath ?? '',
          content: writeContent ?? '',
          expectedResolvedPath: args.expectedResolvedPath,
        });
        return { ok: true as const, ...r };
      } catch (err) {
        if (
          err instanceof FileServiceRpcError &&
          err.code === 'OPERATION_FAILED' &&
          err.message.startsWith('FILE_TARGET_CHANGED:')
        ) {
          return bad('FILE_TARGET_CHANGED');
        }
        throw err;
      }
    }
    case 'createFile':
      return {
        ok: true as const,
        stat: await request('createFile', { workdir, relPath: args.relPath ?? '' }),
      };
    case 'createFolder':
      return {
        ok: true as const,
        stat: await request('createFolder', { workdir, relPath: args.relPath ?? '' }),
      };
    case 'renameEntry':
      return {
        ok: true as const,
        stat: await request('renameEntry', {
          workdir,
          fromRel: args.fromRel ?? '',
          toRel: args.toRel ?? '',
        }),
      };
    case 'deleteEntry':
      await request('deleteEntry', { workdir, relPath: args.relPath ?? '' });
      return { ok: true as const };
    case 'listAllFiles':
      return request('listAllFiles', { workdir, cap: args.cap });
    case 'exportFileStart':
    case 'exportFileStatus':
    case 'fileUrl':
      return bad('exportFile is not supported for nested SSH workdirs yet');
    case 'exportDirStart':
    case 'exportDirStatus':
      return bad('REMOTE_UNSUPPORTED: nested SSH workdir');
    case 'thumbnail':
      return {
        ok: false as const,
        code: 'THUMB_UNSUPPORTED' as const,
        message: 'nested SSH workdir',
      };
    case 'searchCollect':
      return sshSearchCollect(
        hostId,
        {
          workdir,
          query: args.query ?? '',
          caseSensitive: args.caseSensitive === true,
          maxMatches: Math.min(
            args.maxMatches ?? SEARCH_COLLECT_MAX_MATCHES,
            SEARCH_COLLECT_MAX_MATCHES,
          ),
        },
        gate,
      );
    default:
      return bad(`unknown op: ${args.op}`);
  }
}

function assertFileBrowserCurrent(): void {
  if (isAppSessionBoundaryPending()) {
    throwIpcError('OWNER_CHANGED', 'File operation belongs to an inactive account');
  }
}

function captureFileBrowserWriteAdmission(): () => void {
  const owner = getActiveDataOwnerPushStamp();
  const assertOwner = () => {
    assertFileBrowserCurrent();
    const current = getActiveDataOwnerPushStamp();
    if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
      throwIpcError('OWNER_CHANGED', 'File operation belongs to an inactive account');
    }
  };
  assertOwner();
  return assertOwner;
}

const handleRemoteOp = createFileBrowserRemoteOpHandler({
  checkRemoteWorkingDir: (dir) => checkRemoteWorkingDir(dir),
  getRipgrepBinaryPath: () => getRipgrepBinaryPath(),
  assertCurrent: assertFileBrowserCurrent,
  captureWriteAdmission: () => captureFileBrowserWriteAdmission(),
  capabilities: {
    fileRead: true,
    dirExport: true,
    folderAttachment: true,
  },
  resolveWorkdirExecution: (workdir, localProbe) => resolveWorkdirExecution(workdir, localProbe),
  executeSshOp: (params) => executeDesktopSshRemoteOp(params),
  fileUrl: async (workdir, relPath) => {
    const st = await statEntry(workdir, relPath);
    if (st.type !== 'file') return bad('not a file');
    const url = new URL('xdt-file://open');
    url.searchParams.set('path', path.resolve(workdir, relPath));
    url.searchParams.set('baseDir', workdir);
    url.searchParams.set('maxBytes', String(Math.max(1, st.size)));
    return { ok: true, url: url.toString(), size: st.size, mtimeMs: st.mtimeMs };
  },
  exportFileStart: async (workdir, relPath, options) => {
    try {
      const st = await statEntry(workdir, relPath);
      if (options.maxBytes !== undefined && st.size > options.maxBytes) {
        return bad('REMOTE_FILE_TOO_LARGE');
      }
      const abs = path.resolve(workdir, relPath);
      const realAbs = await fsp.realpath(abs);
      const realRoot = await fsp.realpath(workdir);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
        return bad(`path escapes workdir: ${relPath}`);
      }
      const videoCompat = options.videoCompat === 'mp4' ? 'mp4' : undefined;
      const ownerScope = activeOwnerScopeKey();
      const sharedTaskScope = getDeviceLinkInvokeContext()?.sharedTask?.author.sharedTaskId ?? '';
      const transportScope = agentNetMediaCacheScope() ?? '';
      const dedupKey = JSON.stringify([
        ownerScope,
        transportScope,
        sharedTaskScope,
        realAbs,
        st.size,
        st.mtimeMs,
        options.maxBytes ?? null,
        videoCompat ?? null,
      ]);
      const reuseKey = `${dedupKey}:reusable`;
      const assertCurrent = () => {
        if (activeOwnerScopeKey() !== ownerScope) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
      };
      return startCoordinatedExportJob(exportUploadCoordinator, {
        ownerScope,
        dedupKey,
        reuseKey,
        realAbs,
        initialSize: st.size,
        mtimeMs: st.mtimeMs,
        maxBytes: options.maxBytes,
        videoCompat,
        reusable: options.reusable === true,
        skipCache: options.skipCache === true,
        jobs: exportJobs,
        setTerminal: setExportJobTerminal,
        assertCurrent,
        resolveCompat: (filePath) => resolveCompatMp4ForFile(filePath, undefined),
        upload: (filePath, opts) => uploadLocalFile(filePath, opts),
        onError: (transferId, err) => log.warn('exportFile upload failed', { transferId }, err),
      });
    } catch (err) {
      return bad(String(err));
    }
  },
  exportFileStatus: (transferId) => {
    const job = exportJobs.get(transferId ?? '');
    if (!job) return bad(`unknown transfer: ${transferId ?? '<none>'}`);
    return {
      ok: true as const,
      state: job.state,
      key: job.key,
      message: job.message,
      size: job.size,
      uploaded: job.uploaded,
      ...(job.mimeType ? { mimeType: job.mimeType } : {}),
    };
  },
  exportDirStart: async (workdir, relPath) => {
    const ctx = getDeviceLinkInvokeContext();
    if (!ctx?.controllerDeviceId || ctx.sharedTask) return bad('REMOTE_UNSUPPORTED');
    try {
      if (relPath && (await statEntry(workdir, relPath)).type !== 'directory') {
        return bad('not a directory');
      }
      const absDir = path.resolve(workdir, relPath);
      if (!isDirectoryArchiveAllowed(absDir)) {
        return bad('FORBIDDEN: path is not allowed');
      }
      const realAbs = await fsp.realpath(absDir);
      const realRoot = await fsp.realpath(workdir);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
        return bad(`path escapes workdir: ${relPath}`);
      }
      if (!isDirectoryArchiveAllowed(realAbs)) {
        return bad('FORBIDDEN: path is not allowed');
      }
      dirExportDeps ??= createDirExportDeps();
      return {
        ok: true as const,
        transferId: startDirExport(realAbs, ctx.controllerDeviceId, dirExportDeps),
      };
    } catch (err) {
      return bad(String(err));
    }
  },
  exportDirStatus: (transferId) => {
    const status = getDirExportStatus(transferId ?? '');
    if (!status) return bad(`unknown transfer: ${transferId ?? '<none>'}`);
    return { ok: true as const, ...status };
  },
});

interface LocalWatchHandle {
  manager: WorkdirWatchManager;
  watchDir: string;
  ownerStamp?: PushOwnerStamp;
}

const localWatchHandles = new Map<string, LocalWatchHandle>();
const localWatchWorkdirs = new Set<string>();
const sshWatchOffs = new Map<string, () => void>();
const fsWatchDesired = new Set<string>();
const fsWatchStarting = new Map<string, symbol>();

function isSameOwnerStamp(
  left: PushOwnerStamp | undefined,
  right: PushOwnerStamp | undefined,
): boolean {
  return (
    left?.dataOwnerId === right?.dataOwnerId && left?.ownerGeneration === right?.ownerGeneration
  );
}

function isOwnerStampCurrent(ownerStamp: PushOwnerStamp | undefined): boolean {
  return isSameOwnerStamp(ownerStamp, getSafeDataOwnerPushStamp());
}

async function onFsWatchSubscribed(workdir: string): Promise<void> {
  fsWatchDesired.add(workdir);
  await startFsWatchIfDesired(workdir);
}

async function startFsWatchIfDesired(workdir: string): Promise<void> {
  if (!fsWatchDesired.has(workdir)) return;
  if (
    localWatchWorkdirs.has(workdir) ||
    sshWatchOffs.has(workdir) ||
    fsWatchStarting.has(workdir)
  ) {
    return;
  }
  const token = Symbol(workdir);
  fsWatchStarting.set(workdir, token);
  try {
    await onFsWatchSubscribedInner(workdir, token);
  } finally {
    if (fsWatchStarting.get(workdir) === token) fsWatchStarting.delete(workdir);
  }
}

function isInsideRevealableIgnoreDir(relPath: string): boolean {
  const segments = relPath.split('/');
  return segments.slice(0, -1).some((segment) => REVEALABLE_IGNORE_DIR_NAMES.has(segment.toLowerCase()));
}

function scheduleFsWatchReconcile(workdir: string): void {
  const timer = setTimeout(() => {
    if (fsWatchDesired.has(workdir)) void startFsWatchIfDesired(workdir);
  }, 0);
  timer.unref?.();
}

function isFsWatchStartCurrent(workdir: string, token: symbol): boolean {
  return fsWatchDesired.has(workdir) && fsWatchStarting.get(workdir) === token;
}

async function onFsWatchSubscribedInner(workdir: string, token: symbol): Promise<void> {
  const guardResult = await checkRemoteWorkingDir(workdir);
  if (!isFsWatchStartCurrent(workdir, token)) return;
  if (!guardResult.allowed && guardResult.reason === 'invalid') {
    log.warn('fs-watch subscribe rejected by guard', { workdir, reason: guardResult.reason });
    return;
  }
  const exec = await resolveWorkdirExecution(workdir, guardResult);
  if (!isFsWatchStartCurrent(workdir, token)) return;
  if (exec.kind === 'unavailable') {
    log.warn('device fs-watch skipped: workdir unavailable', { workdir, reason: exec.reason });
    return;
  }
  if (exec.kind === 'ambiguous') {
    log.warn('device fs-watch skipped: workdir endpoint ambiguous', {
      workdir,
      reason: exec.reason,
    });
    return;
  }
  if (exec.kind === 'local' && !guardResult.allowed) {
    log.warn('fs-watch subscribe rejected by guard', { workdir, reason: guardResult.reason });
    return;
  }
  const ownerStamp = getSafeDataOwnerPushStamp();
  if (exec.kind === 'local') {
    const watchDir =
      guardResult.allowed && guardResult.workingDir ? guardResult.workingDir : workdir;
    let localWatch = localWatchHandles.get(workdir);
    if (!localWatch) {
      const manager = new WorkdirWatchManager((event) => {
        if (!fsWatchDesired.has(workdir)) return;
        const payload = watchDir === workdir ? event : { ...event, workdir };
        pushToTopicSubscribers(FILE_BROWSER_EVENT_CHANNEL, payload, ownerStamp);
      });
      localWatch = { manager, watchDir, ownerStamp };
      localWatchHandles.set(workdir, localWatch);
    }
    const activeLocalWatch = localWatch;
    try {
      await activeLocalWatch.manager.start(activeLocalWatch.watchDir, { hideMetaFiles: true });
      if (
        !isFsWatchStartCurrent(workdir, token) ||
        localWatchHandles.get(workdir) !== activeLocalWatch ||
        !isOwnerStampCurrent(activeLocalWatch.ownerStamp)
      ) {
        activeLocalWatch.manager.stop(activeLocalWatch.watchDir);
        if (localWatchHandles.get(workdir) === activeLocalWatch) {
          localWatchHandles.delete(workdir);
        }
        if (fsWatchDesired.has(workdir)) scheduleFsWatchReconcile(workdir);
        return;
      }
      localWatchWorkdirs.add(workdir);
      log.info('device fs-watch started (local)', { workdir: activeLocalWatch.watchDir });
    } catch (err) {
      localWatchWorkdirs.delete(workdir);
      if (localWatchHandles.get(workdir) === activeLocalWatch) {
        localWatchHandles.delete(workdir);
      }
      log.warn('device fs-watch start failed', {
        workdir: activeLocalWatch.watchDir,
        error: String(err),
      });
    }
    return;
  }
  const mgr = getRemoteFileBrowser();
  const hostId = exec.hostId;
  const offEvent = mgr.onHostEvent(hostId, (evt) => {
    if (evt.event !== 'fileTree') return;
    const data = evt.data as { workdir: string; relPath?: string };
    if (data.workdir !== workdir) return;
    if (!fsWatchDesired.has(workdir)) return;
    if (typeof data.relPath === 'string' && isInsideRevealableIgnoreDir(data.relPath)) return;
    pushToTopicSubscribers(FILE_BROWSER_EVENT_CHANNEL, evt.data, ownerStamp);
  });
  let listenersDisposed = false;
  let offReconnect = (): void => undefined;
  const disposeListeners = (): void => {
    if (listenersDisposed) return;
    listenersDisposed = true;
    offEvent();
    offReconnect();
  };
  const stopWatch = (): void => {
    disposeListeners();
    void mgr
      .request(hostId, 'watchStop', { workdir, consumerId: 'device-link' })
      .catch(() => undefined);
  };
  const isRegistered = (): boolean => sshWatchOffs.get(workdir) === stopWatch;
  const disposeStaleWatch = (): void => {
    const registeredStop = sshWatchOffs.get(workdir);
    if (registeredStop === stopWatch) {
      sshWatchOffs.delete(workdir);
      stopWatch();
    } else if (registeredStop) {
      disposeListeners();
    } else {
      stopWatch();
    }
    if (fsWatchDesired.has(workdir)) scheduleFsWatchReconcile(workdir);
  };
  const startSshWatch = async (requireStartupToken: boolean): Promise<boolean> => {
    const isCurrent = (): boolean =>
      fsWatchDesired.has(workdir) &&
      isRegistered() &&
      isOwnerStampCurrent(ownerStamp) &&
      (!requireStartupToken || isFsWatchStartCurrent(workdir, token));
    if (!isCurrent()) {
      disposeStaleWatch();
      return false;
    }
    try {
      await mgr.request(hostId, 'watchStart', {
        workdir,
        hideMetaFiles: true,
        consumerId: 'device-link',
      });
    } catch (err) {
      if (!isCurrent()) disposeStaleWatch();
      throw err;
    }
    if (!isCurrent()) {
      disposeStaleWatch();
      return false;
    }
    return true;
  };
  sshWatchOffs.set(workdir, stopWatch);
  offReconnect = mgr.onHostConnected(hostId, () => {
    void startSshWatch(false).catch((err) => {
      log.warn('device fs-watch ssh reconnect failed', {
        workdir,
        hostId,
        error: String(err),
      });
    });
  });
  try {
    if (!(await startSshWatch(true))) return;
    log.info('device fs-watch started (ssh nested)', { workdir, hostId });
  } catch (err) {
    log.warn('device fs-watch ssh start failed', { workdir, hostId, error: String(err) });
  }
}

function onFsWatchReleased(workdir: string): void {
  fsWatchDesired.delete(workdir);
  const localWatch = localWatchHandles.get(workdir);
  if (localWatchWorkdirs.has(workdir) || !fsWatchStarting.has(workdir)) {
    if (localWatch) {
      localWatchHandles.delete(workdir);
      localWatch.manager.stop(localWatch.watchDir);
    }
  }
  if (localWatchWorkdirs.delete(workdir)) {
    log.info('device fs-watch stopped (local)', { workdir });
  }
  const offSsh = sshWatchOffs.get(workdir);
  if (offSsh) {
    sshWatchOffs.delete(workdir);
    offSsh();
    log.info('device fs-watch stopped (ssh nested)', { workdir });
  }
}

export function registerFileBrowserDeviceOp(): void {
  ipcMain.handle(FILE_BROWSER_REMOTE_OP_CHANNEL, async (_event, args: RemoteOpArgs) => {
    return handleRemoteOp(args);
  });

  subscriptions.setTopicsSubscribedListener((topics) => {
    for (const t of topics) {
      const workdir = parseFsWatchTopic(t);
      if (workdir) void onFsWatchSubscribed(workdir);
    }
  });
  subscriptions.setTopicsReleasedListener((topics) => {
    for (const t of topics) {
      const workdir = parseFsWatchTopic(t);
      if (workdir) onFsWatchReleased(workdir);
    }
  });

  log.info('file-browser device-op registered');
}

export const __deviceOpTesting = {
  handleRemoteOp,
  onFsWatchSubscribed,
  onFsWatchReleased,
};
