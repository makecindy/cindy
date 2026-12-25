import { constants, createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MigrationFile, MigrationFileRef } from '@cindy/device-link';

import { sanitizeSaveFileName } from '../cindy-brain/dirDeposit.js';
import { createLogger } from '../logger.js';
import { assertDiskCapacity } from '../task-migration/resources.js';
import { receiveParts } from '../task-migration/transferParts.js';
import type { ChatFileDeps, ChatFileFetchArgs, ChatFileFetchResult } from './chat-file.js';
import { isForbiddenError, isSymlinkEscapeError, toWorkdirRel } from './chat-file.js';
import { isWorkdirRoot } from '../../shared/workdirPath.js';
import { isTransientDeviceExportStatusError } from './device-export-status-error.js';
import { extractDirectoryArchive } from './dir-archive.js';
import type { DirExportStatus } from './dir-export.js';
import { downloadCandidateName } from './downloadNameCore.js';
import type { FetchProgressFn } from './remote-file-cache.js';

const log = createLogger('file-browser/chat-download');

export type ChatDownloadPhase = 'pack' | 'upload' | 'download' | 'extract';
export type ChatDownloadProgress = (
  received: number,
  total: number,
  phase: ChatDownloadPhase,
) => void;

export type ChatDownloadResult =
  | { ok: true; path: string; stale: boolean; skipped: number }
  | {
      ok: false;
      code: Exclude<ChatFileFetchResult, { ok: true }>['code'] | 'REMOTE_UNSUPPORTED' | 'NO_SPACE';
      message?: string;
    };

export interface SshTarStream {
  stream: Readable;
  done: Promise<number | null>;
  stderr(): string;
  kill(): void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
}

function isPrematureCloseError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ERR_STREAM_PREMATURE_CLOSE';
}

function waitForTarDone(done: Promise<number | null>, signal?: AbortSignal): Promise<number | null> {
  if (!signal) return done;
  if (signal.aborted) return Promise.reject(new Error('DOWNLOAD_CANCELLED'));
  return new Promise<number | null>((resolve, reject) => {
    const onAbort = () => reject(new Error('DOWNLOAD_CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    done.then(
      (code) => {
        signal.removeEventListener('abort', onAbort);
        resolve(code);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface ChatDownloadDeps extends Pick<ChatFileDeps, 'sshStat' | 'sshStatAbs' | 'deviceStat'> {
  downloadsDir(): string;
  fetchFile(
    args: ChatFileFetchArgs,
    onProgress: FetchProgressFn,
    signal?: AbortSignal,
  ): Promise<ChatFileFetchResult>;
  deviceOp<T>(deviceId: string, args: Record<string, unknown>): Promise<T>;
  receivePart(
    deviceId: string,
    part: MigrationFileRef,
    destination: string,
    onProgress: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  discardPart(deviceId: string, part: MigrationFileRef): Promise<void>;
  sshTar(hostId: string, absDir: string): Promise<SshTarStream>;
  pollMs?: number;
}

const POLL_MS = 1500;
const MAX_TRANSIENT_POLL_FAILURES = 20;

function errorCode(err: unknown): Exclude<ChatDownloadResult, { ok: true }>['code'] {
  if (isForbiddenError(err)) return 'FORBIDDEN';
  const message = String(err);
  if (/REMOTE_UNSUPPORTED/.test(message)) return 'REMOTE_UNSUPPORTED';
  if (/MIGRATION_NO_SPACE|ENOSPC/.test(message)) return 'NO_SPACE';
  return 'FETCH_FAILED';
}

function splitParentAndBase(absPath: string): { parent: string; base: string } | null {
  const p = /^[A-Za-z]:[\\/]|^\\\\/.test(absPath) ? path.win32 : path.posix;
  const normalized = p.resolve(absPath);
  const parent = p.dirname(normalized);
  const base = p.basename(normalized);
  if (!parent || !base || parent === normalized) return null;
  return { parent, base };
}

const pendingWindowsDownloads = new Set<string>();

async function placeEntry(
  source: string,
  dir: string,
  name: string,
  directory: boolean,
): Promise<string> {
  for (let n = 0; ; n++) {
    const target = path.join(dir, downloadCandidateName(name, n));
    const key = process.platform === 'win32' ? target.toLowerCase() : undefined;
    if (key && pendingWindowsDownloads.has(key)) continue;
    if (key) pendingWindowsDownloads.add(key);
    try {
      if (await tryPlaceEntry(source, target, directory)) return target;
    } finally {
      if (key) pendingWindowsDownloads.delete(key);
    }
  }
}

async function tryPlaceEntry(source: string, target: string, directory: boolean): Promise<boolean> {
  try {
    if (directory) await fsp.mkdir(target);
    else await fsp.writeFile(target, '', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  const removePlaceholder = directory && process.platform === 'win32';
  if (removePlaceholder) await fsp.rmdir(target);
  try {
    await fsp.rename(source, target);
    return true;
  } catch (err) {
    if (!removePlaceholder) {
      await (directory ? fsp.rmdir(target) : fsp.rm(target, { force: true })).catch(
        () => undefined,
      );
    }
    throw err;
  }
}

function isRef(value: unknown): value is MigrationFileRef {
  const r = value as MigrationFileRef;
  return (
    !!r &&
    typeof r.ref === 'string' &&
    r.ref.length <= 4096 &&
    Number.isSafeInteger(r.size) &&
    r.size >= 0 &&
    typeof r.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(r.sha256)
  );
}

function parseExportedFile(value: unknown): MigrationFile | null {
  if (isRef(value)) return value;
  const v = value as { size?: unknown; parts?: unknown };
  if (!v || !Number.isSafeInteger(v.size) || !Array.isArray(v.parts) || v.parts.length > 10_000)
    return null;
  if (!v.parts.every(isRef)) return null;
  const parts = v.parts as MigrationFileRef[];
  const size = parts.reduce((sum, p) => sum + p.size, 0);
  return size === v.size ? { size, parts } : null;
}

async function downloadDeviceDirectory(
  deviceId: string,
  workdir: string,
  relPath: string,
  staging: string,
  root: string,
  onProgress: ChatDownloadProgress,
  deps: ChatDownloadDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal);
  const caps = await deps
    .deviceOp<{ dirExport?: boolean }>(deviceId, { op: 'caps', workdir })
    .catch(() => null);
  if (caps?.dirExport !== true) throw new Error('REMOTE_UNSUPPORTED');
  const start = await deps.deviceOp<{ ok: boolean; transferId?: string; message?: string }>(
    deviceId,
    { op: 'exportDirStart', workdir, relPath },
  );
  if (!start?.ok || !start.transferId) throw new Error(start?.message ?? 'exportDirStart failed');
  const known = new Map<string, MigrationFileRef>();
  const taken = new Set<string>();
  const remember = (parts: unknown) => {
    if (Array.isArray(parts)) for (const p of parts) if (isRef(p)) known.set(p.ref, p);
  };
  try {
    const status = await waitDirExport(
      deviceId,
      workdir,
      start.transferId,
      remember,
      onProgress,
      deps,
      signal,
    );
    const file = parseExportedFile(status.file);
    if (!file) throw new Error('invalid exported file');
    remember('parts' in file ? file.parts : [file]);
    const archive = path.join(staging, 'archive.tar');
    let received = 0;
    await receiveParts(file, archive, async (part, destination) => {
      throwIfAborted(signal);
      await deps.receivePart(
        deviceId,
        part,
        destination,
        (bytes) => onProgress(received + bytes, file.size, 'download'),
        signal,
      );
      taken.add(part.ref);
      received += part.size;
    });
    throwIfAborted(signal);
    onProgress(0, file.size, 'extract');
    await assertDiskCapacity([{ path: staging, bytes: file.size }]);
    return (await extractDirectoryArchive(createReadStream(archive), root, { signal })) + status.skipped;
  } catch (err) {
    for (const [ref, part] of known)
      if (!taken.has(ref)) await deps.discardPart(deviceId, part).catch(() => undefined);
    throw signal?.aborted ? new Error('DOWNLOAD_CANCELLED') : err;
  }
}

async function waitDirExport(
  deviceId: string,
  workdir: string,
  transferId: string,
  remember: (parts: unknown) => void,
  onProgress: ChatDownloadProgress,
  deps: ChatDownloadDeps,
  signal?: AbortSignal,
): Promise<DirExportStatus> {
  for (let transient = 0; ;) {
    await new Promise((r) => setTimeout(r, deps.pollMs ?? POLL_MS));
    throwIfAborted(signal);
    let status: (DirExportStatus & { ok: boolean }) | undefined;
    try {
      status = await deps.deviceOp(deviceId, { op: 'exportDirStatus', workdir, transferId });
      transient = 0;
    } catch (err) {
      if (isTransientDeviceExportStatusError(err) && ++transient <= MAX_TRANSIENT_POLL_FAILURES)
        continue;
      throw err;
    }
    if (!status?.ok) throw new Error(status?.message ?? 'exportDirStatus failed');
    remember(status.parts);
    if (status.state === 'error') throw new Error(status.message ?? 'remote export failed');
    if (status.state === 'packing') onProgress(status.packed, 0, 'pack');
    else onProgress(status.sent, status.total, 'upload');
    if (status.state === 'done') return status;
  }
}

async function downloadSshDirectory(
  hostId: string,
  absDir: string,
  root: string,
  onProgress: ChatDownloadProgress,
  deps: ChatDownloadDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal);
  const tar = await deps.sshTar(hostId, absDir);
  let killed = false;
  const killTar = () => {
    if (killed) return;
    killed = true;
    tar.kill();
  };
  if (signal?.aborted) {
    killTar();
    tar.stream.destroy();
    throw new Error('DOWNLOAD_CANCELLED');
  }
  const onAbort = () => killTar();
  signal?.addEventListener('abort', onAbort, { once: true });
  let received = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      received += chunk.length;
      onProgress(received, 0, 'download');
      done(null, chunk);
    },
  });
  let skipped: number;
  try {
    const piped = pipeline(tar.stream, count, { signal });
    const extracted = extractDirectoryArchive(count, root, { signal }).catch((err: unknown) => {
      count.destroy(err as Error);
      throw err;
    });
    const [pipeResult, extractResult] = await Promise.allSettled([piped, extracted]);
    if (pipeResult.status === 'rejected' || extractResult.status === 'rejected') {
      if (pipeResult.status === 'rejected' && !isPrematureCloseError(pipeResult.reason)) {
        throw pipeResult.reason;
      }
      if (extractResult.status === 'rejected' && !isPrematureCloseError(extractResult.reason)) {
        throw extractResult.reason;
      }
      throw pipeResult.status === 'rejected'
        ? pipeResult.reason
        : (extractResult as PromiseRejectedResult).reason;
    }
    skipped = extractResult.value;
    tar.stream.destroy();
    throwIfAborted(signal);
    const code = await waitForTarDone(tar.done, signal);
    throwIfAborted(signal);
    if (code === 0) return skipped;
    if (code == null || received === 0) {
      throw new Error(`remote tar failed (${code}): ${tar.stderr()}`);
    }
    return skipped + 1;
  } catch (err) {
    killTar();
    tar.stream.destroy();
    throw signal?.aborted ? new Error('DOWNLOAD_CANCELLED') : err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function downloadChatEntry(
  args: ChatFileFetchArgs,
  onProgress: ChatDownloadProgress,
  deps: ChatDownloadDeps,
  signal?: AbortSignal,
): Promise<ChatDownloadResult> {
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
  const isRoot = isWorkdirRoot(workdir, absPath);
  const nestedSsh = origin.kind === 'device' && Boolean(origin.ssh);
  if (isRoot && nestedSsh) return { ok: false, code: 'REMOTE_UNSUPPORTED' };
  const relPath = isRoot ? '' : toWorkdirRel(workdir, absPath);
  let isDirectory = isRoot;
  let sshAbsDir = isRoot ? workdir : relPath ? path.posix.join(workdir, relPath) : absPath;
  let deviceDirWorkdir = workdir;
  let deviceDirRelPath = relPath ?? '';
  const sshPathLike = absPath.startsWith('/') || absPath === '~' || absPath.startsWith('~/');
  if (relPath && !nestedSsh) {
    try {
      const stat =
        origin.kind === 'ssh'
          ? await deps.sshStat(origin.remoteHostId, workdir, relPath)
          : await deps.deviceStat(origin.deviceId, workdir, relPath);
      isDirectory = stat.type === 'directory';
    } catch (err) {
      if (origin.kind === 'ssh' && isSymlinkEscapeError(err) && deps.sshStatAbs && sshPathLike) {
        try {
          const absStat = await deps.sshStatAbs(origin.remoteHostId, absPath);
          if (absStat.type === 'directory') {
            isDirectory = true;
            sshAbsDir = absStat.absPath;
          }
        } catch (absErr) {
          if (isForbiddenError(absErr)) {
            return { ok: false, code: 'FORBIDDEN', message: String(absErr) };
          }
        }
      }
    }
  } else if (!isRoot && !nestedSsh) {
    if (origin.kind === 'ssh' && deps.sshStatAbs && sshPathLike) {
      try {
        const absStat = await deps.sshStatAbs(origin.remoteHostId, absPath);
        if (absStat.type === 'directory') {
          isDirectory = true;
          sshAbsDir = absStat.absPath;
        }
      } catch (err) {
        if (isForbiddenError(err)) {
          return { ok: false, code: 'FORBIDDEN', message: String(err) };
        }
      }
    } else if (origin.kind === 'device') {
      const split = splitParentAndBase(absPath);
      if (split) {
        try {
          const stat = await deps.deviceStat(origin.deviceId, split.parent, split.base);
          if (stat.type === 'directory') {
            isDirectory = true;
            deviceDirWorkdir = absPath;
            deviceDirRelPath = '';
          }
        } catch {
        }
      }
    }
  }
  const name = sanitizeSaveFileName(absPath.split(/[\\/]/).filter(Boolean).pop());
  const downloads = deps.downloadsDir();

  let staging: string | null = null;
  try {
    if (!isDirectory) {
      const fetched = await deps.fetchFile(
        args,
        (received, total, phase) => onProgress(received, total, phase ?? 'download'),
        signal,
      );
      if (!fetched.ok) {
        if (nestedSsh && fetched.message?.includes('[REMOTE_UNSUPPORTED]')) {
          return { ok: false, code: 'REMOTE_UNSUPPORTED' };
        }
        return fetched;
      }
      throwIfAborted(signal);
      await fsp.mkdir(downloads, { recursive: true });
      staging = await fsp.mkdtemp(path.join(downloads, '.cindy-download-'));
      const copy = path.join(staging, 'file');
      await fsp.copyFile(fetched.cachePath, copy, constants.COPYFILE_FICLONE);
      throwIfAborted(signal);
      const target = await placeEntry(copy, downloads, name, false);
      return { ok: true, path: target, stale: fetched.stale, skipped: 0 };
    }
    await fsp.mkdir(downloads, { recursive: true });
    staging = await fsp.mkdtemp(path.join(downloads, '.cindy-download-'));
    const root = path.join(staging, 'root');
    await fsp.mkdir(root);
    const skipped =
      origin.kind === 'ssh'
        ? await downloadSshDirectory(
            origin.remoteHostId,
            sshAbsDir,
            root,
            onProgress,
            deps,
            signal,
          )
        : await downloadDeviceDirectory(
            origin.deviceId,
            deviceDirWorkdir,
            deviceDirRelPath,
            staging,
            root,
            onProgress,
            deps,
            signal,
          );
    throwIfAborted(signal);
    const target = await placeEntry(root, downloads, name, true);
    return { ok: true, path: target, stale: false, skipped };
  } catch (err) {
    return { ok: false, code: errorCode(err), message: String(err) };
  } finally {
    if (staging) {
      const dir = staging;
      await fsp
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        .catch((err) => {
          log.warn('failed to remove chat download staging directory', {
            staging: path.basename(dir),
            code: (err as NodeJS.ErrnoException | null)?.code,
            message: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }
}
