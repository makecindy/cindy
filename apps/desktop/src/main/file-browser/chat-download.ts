import { constants, promises as fsp } from 'node:fs';
import path from 'node:path';
import type { MigrationFileRef } from '@cindy/device-link';

import { sanitizeSaveFileName } from '../cindy-brain/dirDeposit.js';
import { createLogger } from '../logger.js';
import { assertDiskCapacity } from '../task-migration/resources.js';
import { receiveParts } from '../task-migration/transferParts.js';
import type { ChatFileDeps, ChatFileFetchArgs, ChatFileFetchResult } from './chat-file.js';
import { isForbiddenError, isSymlinkEscapeError, toWorkdirRel } from './chat-file.js';
import {
  cleanupStagingDirCore,
  downloadDeviceDirectoryCore,
  downloadSshDirectoryCore,
  throwIfDownloadAborted as throwIfAborted,
  type SshTarStream,
} from './chatDownloadCore.js';
import { isWorkdirRoot } from '../../shared/workdirPath.js';
import { extractDirectoryArchive } from './dir-archive.js';
import { downloadCandidateName } from './downloadNameCore.js';
import type { FetchProgressFn } from './remote-file-cache.js';

const log = createLogger('file-browser/chat-download');

export type { SshTarStream };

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
  sshTar(hostId: string, absDir: string, signal?: AbortSignal): Promise<SshTarStream>;
  pollMs?: number;
}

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
  if (signal?.aborted) return { ok: false, code: 'FETCH_FAILED', message: 'Error: DOWNLOAD_CANCELLED' };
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
        ? await downloadSshDirectoryCore(
            root,
            {
              openTar: (openSignal) =>
                openSignal
                  ? deps.sshTar(origin.remoteHostId, sshAbsDir, openSignal)
                  : deps.sshTar(origin.remoteHostId, sshAbsDir),
              extractArchive: extractDirectoryArchive,
              onProgress: (bytes) => onProgress(bytes, 0, 'download'),
            },
            signal,
          )
        : await downloadDeviceDirectoryCore(
            origin.deviceId,
            deviceDirWorkdir,
            deviceDirRelPath,
            staging,
            root,
            {
              deviceOp: deps.deviceOp,
              receiveParts,
              receivePart: deps.receivePart,
              discardPart: deps.discardPart,
              assertDiskCapacity,
              extractArchive: extractDirectoryArchive,
              onProgress,
              pollMs: deps.pollMs,
            },
            signal,
          );
    throwIfAborted(signal);
    const target = await placeEntry(root, downloads, name, true);
    return { ok: true, path: target, stale: false, skipped };
  } catch (err) {
    return { ok: false, code: errorCode(err), message: String(err) };
  } finally {
    if (staging) await cleanupStagingDirCore(staging, { logger: log });
  }
}
