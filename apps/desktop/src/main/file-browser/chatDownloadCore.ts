import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface SshTarStream {
  stream: Readable;
  done: Promise<number | null>;
  stderr(): string;
  kill(): void;
}

export interface ChatDownloadLogger {
  warn(message: string, details: { staging: string; code?: string; message: string }): void;
}

export interface SshDirectoryDownloadCoreDeps {
  openTar(): Promise<SshTarStream>;
  extractArchive(
    input: Readable,
    dest: string,
    options?: { signal?: AbortSignal },
  ): Promise<number>;
  onProgress(received: number, total: number, phase: 'download'): void;
}

export interface CleanupStagingDirCoreDeps {
  rm?: (
    target: string,
    options: { recursive: boolean; force: boolean; maxRetries: number; retryDelay: number },
  ) => Promise<void>;
  logger?: ChatDownloadLogger;
}

export function throwIfDownloadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
}

export function isPrematureCloseError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ERR_STREAM_PREMATURE_CLOSE';
}

export function waitForTarDone(
  done: Promise<number | null>,
  signal?: AbortSignal,
): Promise<number | null> {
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

export async function downloadSshDirectoryCore(
  root: string,
  deps: SshDirectoryDownloadCoreDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfDownloadAborted(signal);
  const tar = await deps.openTar();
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
      deps.onProgress(received, 0, 'download');
      done(null, chunk);
    },
  });
  let skipped: number;
  try {
    const piped = pipeline(tar.stream, count, { signal });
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
    skipped = extractResult.value;
    tar.stream.destroy();
    throwIfDownloadAborted(signal);
    const code = await waitForTarDone(tar.done, signal);
    throwIfDownloadAborted(signal);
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

export async function cleanupStagingDirCore(
  dir: string,
  deps?: CleanupStagingDirCoreDeps,
): Promise<void> {
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
  const remove = deps?.rm ? deps.rm(dir, options) : fsp.rm(dir, options);
  await remove.catch((err) => {
    deps?.logger?.warn('failed to remove chat download staging directory', {
      staging: path.basename(dir),
      code: (err as NodeJS.ErrnoException | null)?.code,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}
