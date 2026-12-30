import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MigrationFile, MigrationFileRef } from '@cindy/device-link';

import type { DirExportStatus } from './dirExportCore.js';
import { isTransientDeviceExportStatusError } from './device-export-status-error.js';

export interface SshTarStream {
  stream: Readable;
  done: Promise<number | null | undefined>;
  stderr(): string;
  kill(): void;
}

export interface ChatDownloadLogFields {
  operation: 'chat-download';
  stage: 'cleanup-staging';
  code: string;
}

export interface ChatDownloadLogger {
  warn(message: string, details: ChatDownloadLogFields): void;
}

export interface SshDirectoryDownloadCoreDeps {
  openTar(signal?: AbortSignal): Promise<SshTarStream>;
  extractArchive(
    input: Readable,
    dest: string,
    options?: { signal?: AbortSignal },
  ): Promise<number>;
  onProgress(received: number, total: number, phase: 'download'): void;
}

export interface DeviceDirectoryDownloadCoreDeps {
  deviceOp<T>(deviceId: string, args: Record<string, unknown>): Promise<T>;
  receiveParts(
    file: MigrationFile,
    destination: string,
    onPart: (part: MigrationFileRef, destination: string) => Promise<void>,
  ): Promise<void>;
  receivePart(
    deviceId: string,
    part: MigrationFileRef,
    destination: string,
    onProgress: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  discardPart(deviceId: string, part: MigrationFileRef): Promise<void>;
  assertDiskCapacity(allocations: Array<{ path: string; bytes: number }>): Promise<void>;
  extractArchive(
    input: Readable,
    dest: string,
    options?: { signal?: AbortSignal },
  ): Promise<number>;
  onProgress(
    received: number,
    total: number,
    phase: 'pack' | 'upload' | 'download' | 'extract',
  ): void;
  pollMs?: number;
}

export interface CleanupStagingDirCoreDeps {
  rm?: (target: string, options: { recursive: true; force: true }) => Promise<void>;
  logger?: ChatDownloadLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const POLL_MS = 1500;
const MAX_TRANSIENT_POLL_FAILURES = 20;
const CLEANUP_TIMEOUT_MS = 750;
const CLEANUP_MAX_ATTEMPTS = 20;
const CLEANUP_RETRY_DELAY_MS = 25;
const CLEANUP_WARNING_INTERVAL_MS = 60_000;
const CLEANUP_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const CLEANUP_LOG_CODES = new Set([
  'EBUSY',
  'EPERM',
  'ENOTEMPTY',
  'ENOENT',
  'EACCES',
  'EINVAL',
  'EIO',
  'ENOSPC',
  'EROFS',
  'UNKNOWN',
]);
const lastCleanupWarning = new Map<string, number>();

export function throwIfDownloadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
}

export function isPrematureCloseError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ERR_STREAM_PREMATURE_CLOSE';
}

export function waitForTarDone(
  done: Promise<number | null | undefined>,
  signal?: AbortSignal,
): Promise<number | null | undefined> {
  if (!signal) return done;
  if (signal.aborted) return Promise.reject(new Error('DOWNLOAD_CANCELLED'));
  return new Promise<number | null | undefined>((resolve, reject) => {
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

export async function downloadSshDirectoryCore(
  root: string,
  deps: SshDirectoryDownloadCoreDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfDownloadAborted(signal);
  let tar: SshTarStream | undefined;
  let killed = false;
  const killTar = () => {
    if (!tar || killed) return;
    killed = true;
    tar.kill();
  };
  const stop = () => {
    killTar();
    if (tar && !tar.stream.destroyed) tar.stream.destroy();
  };
  let cancelReject!: (err: Error) => void;
  const cancellation = new Promise<never>((_, reject) => {
    cancelReject = reject;
  });
  cancellation.catch(() => undefined);
  const onAbort = () => {
    cancelReject(new Error('DOWNLOAD_CANCELLED'));
    stop();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
    const opening = Promise.resolve(deps.openTar(signal)).then((opened) => {
      tar = opened;
      if (signal?.aborted) stop();
      return opened;
    });
    opening.catch(() => undefined);
    const active = await Promise.race([opening, cancellation]);
    throwIfDownloadAborted(signal);
    let received = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        received += chunk.length;
        deps.onProgress(received, 0, 'download');
        done(null, chunk);
      },
    });
    const piped = pipeline(active.stream, count, { signal });
    const extracted = deps.extractArchive(count, root, { signal }).catch((err: unknown) => {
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
    const skipped = extractResult.value;
    if (!active.stream.destroyed) active.stream.destroy();
    throwIfDownloadAborted(signal);
    const code = await Promise.race([waitForTarDone(active.done, signal), cancellation]);
    throwIfDownloadAborted(signal);
    if (code === 0) return skipped;
    if (code == null || received === 0) {
      throw new Error(`remote tar failed (${code}): ${active.stderr()}`);
    }
    return skipped + 1;
  } catch (err) {
    stop();
    throw signal?.aborted ? new Error('DOWNLOAD_CANCELLED') : err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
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

async function waitDirExportCore(
  deviceId: string,
  workdir: string,
  transferId: string,
  remember: (parts: unknown) => void,
  deps: DeviceDirectoryDownloadCoreDeps,
  signal?: AbortSignal,
): Promise<DirExportStatus> {
  for (let transient = 0; ;) {
    await new Promise((r) => setTimeout(r, deps.pollMs ?? POLL_MS));
    throwIfDownloadAborted(signal);
    let status: (DirExportStatus & { ok: boolean }) | undefined;
    try {
      status = await deps.deviceOp(deviceId, { op: 'exportDirStatus', workdir, transferId });
      throwIfDownloadAborted(signal);
      transient = 0;
    } catch (err) {
      if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
      if (isTransientDeviceExportStatusError(err) && ++transient <= MAX_TRANSIENT_POLL_FAILURES)
        continue;
      throw err;
    }
    if (!status?.ok) throw new Error(status?.message ?? 'exportDirStatus failed');
    remember(status.parts);
    if (status.state === 'error') throw new Error(status.message ?? 'remote export failed');
    if (status.state === 'packing') deps.onProgress(status.packed, 0, 'pack');
    else deps.onProgress(status.sent, status.total, 'upload');
    if (status.state === 'done') return status;
  }
}

export async function downloadDeviceDirectoryCore(
  deviceId: string,
  workdir: string,
  relPath: string,
  staging: string,
  root: string,
  deps: DeviceDirectoryDownloadCoreDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfDownloadAborted(signal);
  const caps = await deps
    .deviceOp<{ dirExport?: boolean }>(deviceId, { op: 'caps', workdir })
    .catch(() => null);
  throwIfDownloadAborted(signal);
  if (caps?.dirExport !== true) throw new Error('REMOTE_UNSUPPORTED');
  let start: { ok: boolean; transferId?: string; message?: string };
  try {
    start = await deps.deviceOp<{ ok: boolean; transferId?: string; message?: string }>(deviceId, {
      op: 'exportDirStart',
      workdir,
      relPath,
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
    throw err;
  }
  throwIfDownloadAborted(signal);
  if (!start?.ok || !start.transferId) throw new Error(start?.message ?? 'exportDirStart failed');
  const known = new Map<string, MigrationFileRef>();
  const taken = new Set<string>();
  const remember = (parts: unknown) => {
    if (Array.isArray(parts)) for (const p of parts) if (isRef(p)) known.set(p.ref, p);
  };
  let receiveFailureCancelled: boolean | undefined;
  try {
    const status = await waitDirExportCore(
      deviceId,
      workdir,
      start.transferId,
      remember,
      deps,
      signal,
    );
    const file = parseExportedFile(status.file);
    if (!file) throw new Error('invalid exported file');
    remember('parts' in file ? file.parts : [file]);
    const archive = path.join(staging, 'archive.tar');
    let received = 0;
    await deps.receiveParts(file, archive, async (part, destination) => {
      throwIfDownloadAborted(signal);
      try {
        await deps.receivePart(
          deviceId,
          part,
          destination,
          (bytes) => deps.onProgress(received + bytes, file.size, 'download'),
          signal,
        );
      } catch (err) {
        if (receiveFailureCancelled === undefined) {
          receiveFailureCancelled = signal?.aborted === true;
        }
        throw err;
      }
      taken.add(part.ref);
      received += part.size;
    });
    throwIfDownloadAborted(signal);
    deps.onProgress(0, file.size, 'extract');
    await deps.assertDiskCapacity([{ path: staging, bytes: file.size }]);
    return (await deps.extractArchive(createReadStream(archive), root, { signal })) + status.skipped;
  } catch (err) {
    const cancelled = receiveFailureCancelled ?? signal?.aborted === true;
    for (const [ref, part] of known) {
      if (!taken.has(ref)) await deps.discardPart(deviceId, part).catch(() => undefined);
    }
    throw cancelled ? new Error('DOWNLOAD_CANCELLED') : err;
  }
}

function cleanupErrorCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return typeof code === 'string' && CLEANUP_LOG_CODES.has(code) ? code : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

function warnStagingCleanupFailure(
  error: unknown,
  logger: ChatDownloadLogger | undefined,
  now: () => number,
): void {
  try {
    const code = cleanupErrorCode(error);
    const key = `chat-download:cleanup-staging:${code}`;
    const current = now();
    const last = lastCleanupWarning.get(key);
    if (last !== undefined && current - last >= 0 && current - last < CLEANUP_WARNING_INTERVAL_MS) {
      return;
    }
    lastCleanupWarning.set(key, current);
    logger?.warn('chat download staging cleanup failed', {
      operation: 'chat-download',
      stage: 'cleanup-staging',
      code,
    });
  } catch {
    return;
  }
}

export async function cleanupStagingDirCore(
  dir: string,
  deps: CleanupStagingDirCoreDeps = {},
): Promise<void> {
  const rm =
    deps.rm ?? ((target: string, options: { recursive: true; force: true }) => fsp.rm(target, options));
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  let lastError: unknown;
  for (let attempt = 0; attempt < CLEANUP_MAX_ATTEMPTS; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastError = err;
      if (!CLEANUP_RETRY_CODES.has(cleanupErrorCode(err))) break;
      if (attempt === CLEANUP_MAX_ATTEMPTS - 1) break;
      const remaining = CLEANUP_TIMEOUT_MS - (now() - started);
      if (remaining <= 0) break;
      await sleep(Math.min(CLEANUP_RETRY_DELAY_MS, remaining));
    }
  }
  warnStagingCleanupFailure(lastError, deps.logger, now);
}
