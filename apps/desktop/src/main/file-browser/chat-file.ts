import { copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { ChatFileStatResult } from '../../shared/chatFileStat.js';
import { extractIpcError } from '../../shared/ipcError.js';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import type { FetchProgressFn, RemoteFileIdentity } from './remote-file-cache.js';
import { deviceSshCachePathIdentity, fetchRemoteFileToCache, findStaleCached } from './remote-file-cache.js';

export { toWorkdirRel } from '../../shared/workdirPath.js';

export type ChatFileOrigin =
  | {
      kind: 'device';
      deviceId: string;
      ssh?: { sessionId: string; remoteHostId: string };
    }
  | { kind: 'ssh'; remoteHostId: string };

export interface ChatFileFetchArgs {
  origin: ChatFileOrigin;
  workdir: string;
  absPath: string;
  requestId?: string;
  modifiedWindow?: { startMs: number; endMs: number | null };
}

export { fileTransferRequestId as chatFileProgressRequestId } from './transfer-progress.js';

export type ChatFileFetchResult =
  | { ok: true; cachePath: string; stale: boolean; size: number }
  | {
      ok: false;
      code: 'BAD_ARGS' | 'OUTSIDE_WORKDIR' | 'FORBIDDEN' | 'NOT_FOUND' | 'FETCH_FAILED';
      message?: string;
    };

export interface ChatFileStat {
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

export interface ChatFileAbsStat extends ChatFileStat {
  absPath: string;
}

export interface ChatFileDeps {
  sshStat(hostId: string, workdir: string, relPath: string): Promise<ChatFileStat>;
  sshStatAbs?(hostId: string, absPath: string): Promise<ChatFileAbsStat>;
  deviceStat(deviceId: string, workdir: string, relPath: string): Promise<ChatFileStat>;
  fetchBigFile(
    args: {
      workdir: string;
      relPath: string;
      size: number;
      mtimeMs: number;
      remoteHostId?: string | null;
      deviceId?: string | null;
      ssh?: { sessionId: string; remoteHostId: string; workdir: string };
    },
    onProgress: FetchProgressFn,
    signal?: AbortSignal,
  ): Promise<string>;
  fetchSshAbsFile?(
    args: {
      remoteHostId: string;
      absPath: string;
      size: number;
      mtimeMs: number;
    },
    onProgress: FetchProgressFn,
    signal?: AbortSignal,
  ): Promise<string>;
  deviceMediaFetch(
    deviceId: string,
    url: string,
    signal?: AbortSignal,
    onProgress?: FetchProgressFn,
  ): Promise<
    | { ossKey: string; size: number; inlineBase64?: string }
    | { ossKey: string; size: number; path: string; dispose(): Promise<void> }
  >;
  downloadToFile(
    key: string,
    destPath: string,
    expected?: undefined,
    onProgress?: (downloadedBytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  removeRemote(key: string): void;
  fetchToCache: typeof fetchRemoteFileToCache;
  findStale: typeof findStaleCached;
}

export function buildDevicePathUrl(
  absPath: string,
  ssh?: { sessionId: string; remoteHostId: string; workdir: string },
): string {
  const base = `xdt-file://local/?path=${encodeURIComponent(absPath)}`;
  if (!ssh) return base;
  return (
    `${base}&sessionId=${encodeURIComponent(ssh.sessionId)}` +
    `&remoteHostId=${encodeURIComponent(ssh.remoteHostId)}` +
    `&workdir=${encodeURIComponent(ssh.workdir)}`
  );
}

export type ChatFileStatVerdict = ChatFileStatResult['verdict'];

function errorSummary(err: unknown): string {
  return String((err as Error & { code?: string })?.code ?? '') + ' ' + String(err);
}

export function isSymlinkEscapeError(err: unknown): boolean {
  return /PATH_OUTSIDE_WORKDIR|escapes workdir|symlink outside/i.test(errorSummary(err));
}

export function isForbiddenError(err: unknown): boolean {
  return /\bFORBIDDEN\b|\[PERMISSION_DENIED\]|PERMISSION_DENIED/i.test(errorSummary(err));
}

function isNotFoundError(err: unknown): boolean {
  return /ENOENT|NOT_FOUND|NO_SUCH|no such file|\[MEDIA_SOURCE_MISSING\]/i.test(errorSummary(err));
}

function isValidSshAbsPath(absPath: string): boolean {
  return (
    !absPath.includes('\0') &&
    (absPath.startsWith('/') || absPath === '~' || absPath.startsWith('~/'))
  );
}

function classifyStatError(err: unknown): ChatFileStatVerdict {
  if (isForbiddenError(err)) return 'forbidden';
  if (isNotFoundError(err)) return 'nonfile';
  return 'unknown';
}

export interface ChatHomeResolveArgs {
  origin: { kind: 'ssh'; remoteHostId: string };
  href: string;
}

export interface ChatHomeResolveResult {
  status: 'unique' | 'none';
  candidates: string[];
  kind?: 'file' | 'directory';
}

export async function resolveChatHomePath(
  args: ChatHomeResolveArgs,
  deps: Pick<ChatFileDeps, 'sshStatAbs'>,
): Promise<ChatHomeResolveResult> {
  const href = typeof args?.href === 'string' ? args.href.trim() : '';
  if (
    !args?.origin ||
    args.origin.kind !== 'ssh' ||
    !args.origin.remoteHostId ||
    !deps.sshStatAbs ||
    (href !== '~' && !href.startsWith('~/')) ||
    href.includes('\0')
  ) {
    return { status: 'none', candidates: [] };
  }
  try {
    const stat = await deps.sshStatAbs(args.origin.remoteHostId, href);
    return { status: 'unique', candidates: [stat.absPath], kind: stat.type };
  } catch (err) {
    if (isNotFoundError(err) || isForbiddenError(err)) {
      return { status: 'none', candidates: [] };
    }
    throw err;
  }
}

export async function statChatFile(
  args: ChatFileFetchArgs,
  deps: Pick<ChatFileDeps, 'sshStat' | 'deviceStat' | 'sshStatAbs'>,
): Promise<ChatFileStatVerdict | 'workdir-missing' | 'workdir-not-directory'> {
  const { origin, workdir, absPath } = args ?? ({} as ChatFileFetchArgs);
  if (!workdir || !absPath || !origin) return 'nonfile';
  const window = args.modifiedWindow;
  if (
    window &&
    (!Number.isFinite(window.startMs) ||
      (window.endMs !== null && (!Number.isFinite(window.endMs) || window.endMs <= window.startMs)))
  ) {
    return 'nonfile';
  }
  const verdictFor = (stat: ChatFileStat): ChatFileStatVerdict => {
    if (
      window &&
      (stat.type !== 'file' ||
        !Number.isFinite(stat.mtimeMs) ||
        stat.mtimeMs < window.startMs ||
        (window.endMs !== null && stat.mtimeMs >= window.endMs))
    ) {
      return 'nonfile';
    }
    return stat.type === 'file' ? 'file' : stat.type === 'directory' ? 'directory' : 'nonfile';
  };
  const relPath = toWorkdirRel(workdir, absPath);
  if (origin.kind === 'ssh') {
    if (!origin.remoteHostId) return 'nonfile';
    if (!relPath) {
      if (!isValidSshAbsPath(absPath) || !deps.sshStatAbs) return 'nonfile';
      try {
        const stat = await deps.sshStatAbs(origin.remoteHostId, absPath);
        return verdictFor(stat);
      } catch (err) {
        return classifyStatError(err);
      }
    }
    try {
      const stat = await deps.sshStat(origin.remoteHostId, workdir, relPath);
      return verdictFor(stat);
    } catch (err) {
      if (isSymlinkEscapeError(err) && deps.sshStatAbs && isValidSshAbsPath(absPath)) {
        try {
          const stat = await deps.sshStatAbs(origin.remoteHostId, absPath);
          return verdictFor(stat);
        } catch (absErr) {
          return classifyStatError(absErr);
        }
      }
      return classifyStatError(err);
    }
  }
  if (origin.kind !== 'device' || !origin.deviceId) return 'nonfile';
  if (origin.ssh || !relPath) return 'unknown';
  try {
    const stat = await deps.deviceStat(origin.deviceId, workdir, relPath);
    return verdictFor(stat);
  } catch (err) {
    const wrapper = '[IPC_ERROR] ';
    const cause = err instanceof Error && err.message.startsWith(wrapper)
      ? new Error(err.message.slice(wrapper.length))
      : err;
    const code = extractIpcError(cause)?.code;
    if (code === 'REMOTE_WORKDIR_NOT_FOUND') return 'workdir-missing';
    if (code === 'REMOTE_WORKDIR_NOT_DIRECTORY') return 'workdir-not-directory';
    if (isSymlinkEscapeError(err)) return 'unknown';
    return classifyStatError(err);
  }
}

async function staleFallback(
  deps: ChatFileDeps,
  id: Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath'>,
  err: unknown,
): Promise<ChatFileFetchResult> {
  if (String(err).includes('FILE_PEER_CANCELLED'))
    return { ok: false, code: 'FETCH_FAILED', message: String(err) };
  const stalePath = await deps.findStale(id).catch(() => null);
  if (stalePath) return { ok: true, cachePath: stalePath, stale: true, size: -1 };
  return { ok: false, code: 'FETCH_FAILED', message: String(err) };
}

async function fetchSshAbsChatFile(
  remoteHostId: string,
  absPath: string,
  onProgress: FetchProgressFn,
  deps: ChatFileDeps,
  signal?: AbortSignal,
): Promise<ChatFileFetchResult> {
  if (!isValidSshAbsPath(absPath)) return { ok: false, code: 'BAD_ARGS' };
  if (!deps.sshStatAbs || !deps.fetchSshAbsFile) return { ok: false, code: 'OUTSIDE_WORKDIR' };
  const fallbackRel = absPath.startsWith('/') ? path.posix.resolve(absPath) : absPath;
  let stat: ChatFileAbsStat;
  try {
    stat = await deps.sshStatAbs(remoteHostId, absPath);
  } catch (err) {
    if (isForbiddenError(err)) return { ok: false, code: 'FORBIDDEN', message: String(err) };
    if (isNotFoundError(err)) return { ok: false, code: 'NOT_FOUND', message: String(err) };
    return staleFallback(
      deps,
      { transport: 'ssh', endpointId: remoteHostId, workdir: '', relPath: fallbackRel },
      err,
    );
  }
  if (stat.type !== 'file') return { ok: false, code: 'NOT_FOUND' };
  try {
    const cachePath = await deps.fetchSshAbsFile(
      {
        remoteHostId,
        absPath: stat.absPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      },
      onProgress,
      signal,
    );
    return { ok: true, cachePath, stale: false, size: stat.size };
  } catch (err) {
    if (isForbiddenError(err)) return { ok: false, code: 'FORBIDDEN', message: String(err) };
    if (isNotFoundError(err)) return { ok: false, code: 'NOT_FOUND', message: String(err) };
    return staleFallback(
      deps,
      { transport: 'ssh', endpointId: remoteHostId, workdir: '', relPath: stat.absPath },
      err,
    );
  }
}

export async function fetchChatFile(
  args: ChatFileFetchArgs,
  onProgress: FetchProgressFn,
  deps: ChatFileDeps,
  signal?: AbortSignal,
): Promise<ChatFileFetchResult> {
  const { origin, workdir, absPath } = args ?? ({} as ChatFileFetchArgs);
  if (
    !workdir ||
    !absPath ||
    !origin ||
    (origin.kind !== 'device' && origin.kind !== 'ssh') ||
    (origin.kind === 'device' && !origin.deviceId) ||
    (origin.kind === 'ssh' && !origin.remoteHostId)
  ) {
    return { ok: false, code: 'BAD_ARGS' };
  }

  const relPath = toWorkdirRel(workdir, absPath);

  if (origin.kind === 'ssh') {
    if (!relPath) {
      return fetchSshAbsChatFile(origin.remoteHostId, absPath, onProgress, deps, signal);
    }
    let stat: ChatFileStat;
    try {
      stat = await deps.sshStat(origin.remoteHostId, workdir, relPath);
    } catch (err) {
      if (isSymlinkEscapeError(err) && deps.sshStatAbs && deps.fetchSshAbsFile) {
        return fetchSshAbsChatFile(origin.remoteHostId, absPath, onProgress, deps, signal);
      }
      if (isForbiddenError(err)) return { ok: false, code: 'FORBIDDEN', message: String(err) };
      if (isNotFoundError(err)) {
        return { ok: false, code: 'NOT_FOUND', message: String(err) };
      }
      return staleFallback(
        deps,
        { transport: 'ssh', endpointId: origin.remoteHostId, workdir, relPath },
        err,
      );
    }
    if (stat.type !== 'file') return { ok: false, code: 'NOT_FOUND' };
    try {
      const cachePath = await deps.fetchBigFile(
        {
          workdir,
          relPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          remoteHostId: origin.remoteHostId,
        },
        onProgress,
        signal,
      );
      return { ok: true, cachePath, stale: false, size: stat.size };
    } catch (err) {
      if (isSymlinkEscapeError(err) && deps.sshStatAbs && deps.fetchSshAbsFile) {
        return fetchSshAbsChatFile(origin.remoteHostId, absPath, onProgress, deps, signal);
      }
      return staleFallback(
        deps,
        { transport: 'ssh', endpointId: origin.remoteHostId, workdir, relPath },
        err,
      );
    }
  }

  const sshCtx = origin.ssh ? { ...origin.ssh, workdir } : undefined;
  let fallthroughToDeviceMedia = Boolean(sshCtx) || !relPath;
  if (relPath && !sshCtx) {
    let stat: ChatFileStat | null = null;
    try {
      stat = await deps.deviceStat(origin.deviceId, workdir, relPath);
    } catch (err) {
      if (isSymlinkEscapeError(err)) {
        fallthroughToDeviceMedia = true;
      } else if (isForbiddenError(err)) {
        return { ok: false, code: 'FORBIDDEN', message: String(err) };
      } else if (isNotFoundError(err)) {
        return { ok: false, code: 'NOT_FOUND', message: String(err) };
      } else {
        return staleFallback(
          deps,
          { transport: 'device', endpointId: origin.deviceId, workdir, relPath },
          err,
        );
      }
    }
    if (stat) {
      if (stat.type !== 'file') return { ok: false, code: 'NOT_FOUND' };
      try {
        const cachePath = await deps.fetchBigFile(
          {
            workdir,
            relPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            deviceId: origin.deviceId,
          },
          onProgress,
          signal,
        );
        return { ok: true, cachePath, stale: false, size: stat.size };
      } catch (err) {
        if (isSymlinkEscapeError(err)) {
          fallthroughToDeviceMedia = true;
        } else if (isForbiddenError(err)) {
          return { ok: false, code: 'FORBIDDEN', message: String(err) };
        } else {
          return staleFallback(
            deps,
            { transport: 'device', endpointId: origin.deviceId, workdir, relPath },
            err,
          );
        }
      }
    }
  }

  if (!fallthroughToDeviceMedia) return { ok: false, code: 'FETCH_FAILED' };

  const cacheRel = absPath.replace(/\\/g, '/');
  const pathIdentity = sshCtx ? deviceSshCachePathIdentity(origin.deviceId, sshCtx, absPath) : {
    transport: 'device' as const,
    endpointId: origin.deviceId,
    workdir: '',
    relPath: cacheRel,
  };
  const identity: RemoteFileIdentity = {
    ...pathIdentity,
    size: 0,
    mtimeMs: 0,
  };
  let uploadedKey: string | null = null;
  let consumed = false;
  try {
    const fetched = await deps.deviceMediaFetch(
      origin.deviceId,
      buildDevicePathUrl(absPath, sshCtx),
      signal,
      onProgress,
    );
    if ('path' in fetched || fetched.inlineBase64 !== undefined) {
      try {
        const cachePath = await deps.fetchToCache(
          { ...identity, size: fetched.size },
          async (dest, progress) => {
            if ('path' in fetched) await copyFile(fetched.path, dest);
            else await writeFile(dest, Buffer.from(fetched.inlineBase64!, 'base64'));
            progress(fetched.size, fetched.size);
          },
          onProgress,
          signal,
          sshCtx ? { revalidate: true } : undefined,
        );
        return { ok: true, cachePath, stale: false, size: fetched.size };
      } finally {
        if ('path' in fetched) await fetched.dispose();
      }
    }
    uploadedKey = fetched.ossKey;
    const cachePath = await deps.fetchToCache(
      { ...identity, size: fetched.size },
      async (dest, progress, transferSignal) => {
        consumed = true;
        progress(0, fetched.size);
        try {
          await deps.downloadToFile(
            fetched.ossKey,
            dest,
            undefined,
            (downloaded) => {
              progress(Math.min(downloaded, fetched.size), fetched.size);
            },
            transferSignal,
          );
          progress(fetched.size, fetched.size);
        } finally {
          deps.removeRemote(fetched.ossKey);
        }
      },
      onProgress,
      signal,
      sshCtx ? { revalidate: true } : undefined,
    );
    if (!consumed) deps.removeRemote(fetched.ossKey);
    return { ok: true, cachePath, stale: false, size: fetched.size };
  } catch (err) {
    if (uploadedKey && !consumed) deps.removeRemote(uploadedKey);
    if (isForbiddenError(err)) return { ok: false, code: 'FORBIDDEN', message: String(err) };
    if (isNotFoundError(err)) return { ok: false, code: 'NOT_FOUND', message: String(err) };
    if (sshCtx && String(err).includes('[REMOTE_UNSUPPORTED]')) {
      return { ok: false, code: 'FETCH_FAILED', message: String(err) };
    }
    return staleFallback(
      deps,
      pathIdentity,
      err,
    );
  }
}
