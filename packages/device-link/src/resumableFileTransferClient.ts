import {
  createFileTransferWatchdog,
  FILE_PEER_PROGRESS_SAMPLE_MS,
} from './fileTransferPolicy.js';
import {
  RESUMABLE_FILE_CHUNK_BYTES,
  RESUMABLE_FILE_IN_FLIGHT_MAX_BYTES,
  RESUMABLE_FILE_IN_FLIGHT_MAX_CHUNKS,
  extractFileTransferErrorCode,
  type FileConflictPolicy,
  type ResumableChunkReadResult,
  type ResumableChunkWriteResult,
  type ResumableFileTransferRequest,
  type ResumableFinalizeResult,
  type ResumableTransferSnapshot,
  type ResumableTransferSource,
  type ResumableTransferState,
  type ResumableTransferTarget,
} from './resumableFileTransfer.js';

export type ResumableInvoke = <T = unknown>(
  request: ResumableFileTransferRequest,
) => Promise<T>;

export interface ResumableTransferProgress {
  transferId: string;
  direction: 'upload' | 'download';
  state: ResumableTransferState;
  transferredBytes: number;
  totalBytes: number;
  speedBps: number;
  etaSeconds: number | null;
}

export interface ResumableTransferControl {
  /** Pause without discarding staged bytes on either side. */
  pause(): void;
  /** Resume a paused transfer from the authoritative peer/local offset. */
  resume(): void;
  /** Cancel and request remote + local cleanup of staged partials. */
  cancel(): void;
  readonly isPaused: boolean;
  readonly isCancelled: boolean;
}

export function createResumableTransferControl(): ResumableTransferControl & {
  waitWhilePaused(): Promise<void>;
  onCancel(listener: () => void): () => void;
} {
  let paused = false;
  let cancelled = false;
  const resumeWaiters: Array<() => void> = [];
  const cancelListeners = new Set<() => void>();

  const flushResume = () => {
    while (resumeWaiters.length) resumeWaiters.shift()!();
  };

  return {
    get isPaused() {
      return paused;
    },
    get isCancelled() {
      return cancelled;
    },
    pause() {
      if (cancelled) return;
      paused = true;
    },
    resume() {
      if (cancelled) return;
      paused = false;
      flushResume();
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      paused = false;
      flushResume();
      for (const listener of cancelListeners) {
        try {
          listener();
        } catch {
          /* best-effort observer */
        }
      }
      cancelListeners.clear();
    },
    waitWhilePaused() {
      if (!paused || cancelled) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resumeWaiters.push(resolve);
      });
    },
    onCancel(listener) {
      if (cancelled) {
        listener();
        return () => {};
      }
      cancelListeners.add(listener);
      return () => {
        cancelListeners.delete(listener);
      };
    },
  };
}

/**
 * Transient transport/disconnect errors are recoverable via `resume` offset negotiation.
 * Permanent protocol/security/integrity errors must fail fast without retrying.
 */
export function isRetryableTransferError(error: unknown): boolean {
  const code = extractFileTransferErrorCode(error);
  if (
    code &&
    [
      'FILE_TRANSFER_INVALID',
      'FILE_TRANSFER_DENIED',
      'FILE_TRANSFER_NOT_FOUND',
      'FILE_TRANSFER_EXPIRED',
      'FILE_TRANSFER_PATH_ESCAPE',
      'FILE_TRANSFER_SYMLINK_REJECTED',
      'FILE_TRANSFER_EXISTS',
      'FILE_TRANSFER_INTEGRITY',
      'FILE_TRANSFER_STORAGE',
      'FILE_TRANSFER_TOO_LARGE',
      'FILE_TRANSFER_SOURCE_CHANGED',
      'FILE_TRANSFER_CANCELLED',
    ].includes(code)
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/\b(CHANNEL_NOT_ALLOWED|ACCESS_REVOKED|REMOTE_DISABLED)\b/.test(message)) {
    return false;
  }
  return true;
}

class SpeedTracker {
  private lastSampleTime: number;
  private lastSampleBytes: number;
  private speedBps = 0;

  constructor(
    initialBytes: number,
    private readonly now: () => number,
  ) {
    this.lastSampleTime = now();
    this.lastSampleBytes = initialBytes;
  }

  sample(bytes: number, totalBytes: number): { speedBps: number; etaSeconds: number | null } {
    const time = this.now();
    const dt = time - this.lastSampleTime;
    if (dt >= FILE_PEER_PROGRESS_SAMPLE_MS && bytes >= this.lastSampleBytes) {
      const instant = ((bytes - this.lastSampleBytes) * 1000) / dt;
      this.speedBps = this.speedBps > 0 ? this.speedBps * 0.6 + instant * 0.4 : instant;
      this.lastSampleTime = time;
      this.lastSampleBytes = bytes;
    }
    const remaining = Math.max(0, totalBytes - bytes);
    const etaSeconds =
      this.speedBps > 0 && remaining > 0 ? Math.ceil(remaining / this.speedBps) : null;
    return { speedBps: Math.round(this.speedBps), etaSeconds };
  }
}

export interface RunResumableUploadOptions {
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
  target: ResumableTransferTarget;
  conflictPolicy?: FileConflictPolicy;
  /** Optional existing transferId to resume an earlier interrupted upload. */
  transferId?: string;
  chunkSize?: number;
  maxInFlightBytes?: number;
  maxReconnectRetries?: number;
  retryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Read `[offset, offset + length)` as base64 + optional chunk SHA-256 hex. */
  readChunk(offset: number, length: number): Promise<{ data: string; chunkSha256?: string }>;
  invoke: ResumableInvoke;
  control?: ReturnType<typeof createResumableTransferControl>;
  onProgress?: (progress: ResumableTransferProgress) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Bidirectional resumable upload driver (works on both Node/Desktop and React Native/Mobile).
 *
 * Uses progress-based watchdog (`createFileTransferWatchdog` from `fileTransferPolicy.ts`),
 * bounded chunk memory, pause/resume support, and automatic offset recovery after disconnects.
 */
export async function runResumableUpload(
  options: RunResumableUploadOptions,
): Promise<ResumableFinalizeResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const control = options.control ?? createResumableTransferControl();
  const maxRetries = options.maxReconnectRetries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 1000;

  const assertNotCancelled = () => {
    if (control.isCancelled) throw new Error('FILE_TRANSFER_CANCELLED');
  };

  assertNotCancelled();
  let snapshot: ResumableTransferSnapshot;
  if (options.transferId) {
    snapshot = await options.invoke<ResumableTransferSnapshot>({
      action: 'resume',
      transferId: options.transferId,
    });
  } else {
    snapshot = await options.invoke<ResumableTransferSnapshot>({
      action: 'init',
      direction: 'upload',
      fileName: options.fileName,
      size: options.size,
      sha256: options.sha256,
      chunkSize: options.chunkSize ?? RESUMABLE_FILE_CHUNK_BYTES,
      ...(options.mimeType ? { mimeType: options.mimeType } : {}),
      target: options.target,
      conflictPolicy: options.conflictPolicy ?? 'rename',
    });
  }

  const transferId = snapshot.transferId;
  const chunkSize = Math.min(
    snapshot.chunkSize || RESUMABLE_FILE_CHUNK_BYTES,
    options.maxInFlightBytes ?? RESUMABLE_FILE_IN_FLIGHT_MAX_BYTES,
  );
  let offset = snapshot.receivedBytes;
  const tracker = new SpeedTracker(offset, now);
  let watchdog = createFileTransferWatchdog(now);
  // Seed watchdog with initial resumed offset so progress checks measure forward delta.
  if (offset > 0) watchdog(offset);

  const report = (state: ResumableTransferState) => {
    const { speedBps, etaSeconds } = tracker.sample(offset, options.size);
    options.onProgress?.({
      transferId,
      direction: 'upload',
      state,
      transferredBytes: offset,
      totalBytes: options.size,
      speedBps,
      etaSeconds,
    });
  };

  if (snapshot.state === 'completed') {
    offset = options.size;
    report('completed');
    return {
      transferId,
      state: 'completed',
      fileName: snapshot.fileName,
      size: snapshot.size,
      sha256: snapshot.sha256,
      savedPath: snapshot.savedPath,
    };
  }

  report('active');

  let consecutiveRetries = 0;

  const recoverUploadWithResume = async (
    initialError?: unknown,
  ): Promise<ResumableTransferSnapshot> => {
    let lastError = initialError;
    while (true) {
      assertNotCancelled();
      if (watchdog(offset) === 'stalled') {
        throw new Error('FILE_TRANSFER_STALLED');
      }
      if (consecutiveRetries >= maxRetries) {
        throw lastError ?? new Error('FILE_TRANSFER_UNAVAILABLE');
      }
      consecutiveRetries++;
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      assertNotCancelled();
      try {
        return await options.invoke<ResumableTransferSnapshot>({
          action: 'resume',
          transferId,
        });
      } catch (resumeError) {
        assertNotCancelled();
        if (!isRetryableTransferError(resumeError)) {
          throw resumeError;
        }
        lastError = resumeError;
      }
    }
  };

  try {
    while (offset < options.size) {
      if (control.isPaused) {
        report('paused');
        await control.waitWhilePaused();
        assertNotCancelled();
        // Reset inactivity watchdog after an intentional user pause.
        watchdog = createFileTransferWatchdog(now);
        if (offset > 0) watchdog(offset);
        // Re-sync authoritative offset with receiver after pause (with bounded retry).
        let resumed: ResumableTransferSnapshot;
        try {
          resumed = await options.invoke<ResumableTransferSnapshot>({
            action: 'resume',
            transferId,
          });
        } catch (pauseResumeErr) {
          assertNotCancelled();
          if (!isRetryableTransferError(pauseResumeErr)) throw pauseResumeErr;
          resumed = await recoverUploadWithResume(pauseResumeErr);
        }
        if (resumed.state === 'completed') {
          offset = options.size;
          report('completed');
          return {
            transferId,
            state: 'completed',
            fileName: resumed.fileName,
            size: resumed.size,
            sha256: resumed.sha256,
            savedPath: resumed.savedPath,
          };
        }
        offset = resumed.receivedBytes;
        report('active');
        continue;
      }
      assertNotCancelled();

      const length = Math.min(chunkSize, options.size - offset);
      const { data, chunkSha256 } = await options.readChunk(offset, length);
      assertNotCancelled();

      try {
        const ack = await options.invoke<ResumableChunkWriteResult>({
          action: 'chunk',
          transferId,
          offset,
          data,
          ...(chunkSha256 ? { chunkSha256 } : {}),
        });
        assertNotCancelled();
        if (ack.receivedBytes > offset) {
          offset = ack.receivedBytes;
          consecutiveRetries = 0;
        }
        if (watchdog(offset) === 'stalled') {
          throw new Error('FILE_TRANSFER_STALLED');
        }
        report('active');
      } catch (error) {
        assertNotCancelled();
        const code = extractFileTransferErrorCode(error);
        if (code === 'FILE_TRANSFER_OFFSET_MISMATCH' || isRetryableTransferError(error)) {
          // Re-query authoritative offset from receiver inside bounded retry protection.
          const synced = await recoverUploadWithResume(error);
          if (synced.state === 'completed') {
            offset = options.size;
            report('completed');
            return {
              transferId,
              state: 'completed',
              fileName: synced.fileName,
              size: synced.size,
              sha256: synced.sha256,
              savedPath: synced.savedPath,
            };
          }
          offset = synced.receivedBytes;
          report('active');
          continue;
        }
        throw error;
      }
    }

    assertNotCancelled();
    report('verifying');
    const finalResult = await options.invoke<ResumableFinalizeResult>({
      action: 'finalize',
      transferId,
      sha256: options.sha256,
    });
    report('completed');
    return finalResult;
  } catch (error) {
    if (control.isCancelled) {
      void options.invoke({ action: 'cancel', transferId }).catch(() => {});
      report('cancelled');
      throw new Error('FILE_TRANSFER_CANCELLED');
    }
    report('failed');
    throw error;
  }
}

export interface RunResumableDownloadOptions {
  source: ResumableTransferSource;
  /** Optional existing transferId and local already-received offset to resume. */
  transferId?: string;
  initialOffset?: number;
  chunkSize?: number;
  maxInFlightChunks?: number;
  maxInFlightBytes?: number;
  maxReconnectRetries?: number;
  retryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  invoke: ResumableInvoke;
  /** Persist a received chunk at `offset` (base64 data + expected chunk SHA-256). */
  writeChunk(
    offset: number,
    dataBase64: string,
    chunkSha256: string,
    meta: ResumableTransferSnapshot,
  ): Promise<void>;
  /** Verify full-file SHA-256 and atomically commit the staged download locally. */
  commitDownload(meta: ResumableTransferSnapshot): Promise<{ savedPath: string }>;
  /** Cleanup local staged partial bytes on cancel. */
  discardLocalPartial?(): Promise<void>;
  control?: ReturnType<typeof createResumableTransferControl>;
  onProgress?: (progress: ResumableTransferProgress) => void;
}

/**
 * Bidirectional resumable download driver (works on both Node/Desktop and React Native/Mobile).
 *
 * Maintains bounded in-flight reads for backpressure, verifies every chunk & final SHA-256,
 * pauses without discarding partial bytes, and recovers automatically after disconnects.
 */
export async function runResumableDownload(
  options: RunResumableDownloadOptions,
): Promise<ResumableFinalizeResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const control = options.control ?? createResumableTransferControl();
  const maxRetries = options.maxReconnectRetries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 1000;

  const assertNotCancelled = () => {
    if (control.isCancelled) throw new Error('FILE_TRANSFER_CANCELLED');
  };

  assertNotCancelled();
  const meta = options.transferId
    ? await options.invoke<ResumableTransferSnapshot>({
        action: 'resume',
        transferId: options.transferId,
      })
    : await options.invoke<ResumableTransferSnapshot>({
        action: 'init',
        direction: 'download',
        chunkSize: options.chunkSize ?? RESUMABLE_FILE_CHUNK_BYTES,
        source: options.source,
      });

  const transferId = meta.transferId;
  const maxBytes = options.maxInFlightBytes ?? RESUMABLE_FILE_IN_FLIGHT_MAX_BYTES;
  const chunkSize = Math.min(meta.chunkSize || RESUMABLE_FILE_CHUNK_BYTES, maxBytes);
  const maxWindow = Math.max(
    1,
    Math.min(
      options.maxInFlightChunks ?? RESUMABLE_FILE_IN_FLIGHT_MAX_CHUNKS,
      Math.floor(maxBytes / Math.max(1, chunkSize)) || 1,
    ),
  );

  let offset = Math.max(0, Math.min(options.initialOffset ?? 0, meta.size));
  const tracker = new SpeedTracker(offset, now);
  let watchdog = createFileTransferWatchdog(now);
  if (offset > 0) watchdog(offset);

  const report = (state: ResumableTransferState) => {
    const { speedBps, etaSeconds } = tracker.sample(offset, meta.size);
    options.onProgress?.({
      transferId,
      direction: 'download',
      state,
      transferredBytes: offset,
      totalBytes: meta.size,
      speedBps,
      etaSeconds,
    });
  };

  report('active');
  let consecutiveRetries = 0;

  const recoverDownloadWithResume = async (
    initialError?: unknown,
  ): Promise<ResumableTransferSnapshot> => {
    let lastError = initialError;
    while (true) {
      assertNotCancelled();
      if (watchdog(offset) === 'stalled') {
        throw new Error('FILE_TRANSFER_STALLED');
      }
      if (consecutiveRetries >= maxRetries) {
        throw lastError ?? new Error('FILE_TRANSFER_UNAVAILABLE');
      }
      consecutiveRetries++;
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      assertNotCancelled();
      try {
        return await options.invoke<ResumableTransferSnapshot>({
          action: 'resume',
          transferId,
        });
      } catch (resumeError) {
        assertNotCancelled();
        if (!isRetryableTransferError(resumeError)) {
          throw resumeError;
        }
        lastError = resumeError;
      }
    }
  };

  try {
    while (offset < meta.size) {
      if (control.isPaused) {
        report('paused');
        await control.waitWhilePaused();
        assertNotCancelled();
        watchdog = createFileTransferWatchdog(now);
        if (offset > 0) watchdog(offset);
        try {
          await options.invoke<ResumableTransferSnapshot>({
            action: 'resume',
            transferId,
          });
        } catch (pauseResumeErr) {
          assertNotCancelled();
          if (!isRetryableTransferError(pauseResumeErr)) throw pauseResumeErr;
          await recoverDownloadWithResume(pauseResumeErr);
        }
        report('active');
        continue;
      }
      assertNotCancelled();

      // Issue up to `maxWindow` sequential chunk reads, then drain strictly in order
      // so memory stays <= `maxInFlightBytes` and writes remain strictly sequential.
      const batch: Array<{
        reqOffset: number;
        reqLength: number;
        promise: Promise<ResumableChunkReadResult>;
      }> = [];
      let cursor = offset;
      while (batch.length < maxWindow && cursor < meta.size) {
        const reqLength = Math.min(chunkSize, meta.size - cursor);
        const reqOffset = cursor;
        const promise = options.invoke<ResumableChunkReadResult>({
          action: 'chunk',
          transferId,
          offset: reqOffset,
          length: reqLength,
        });
        // Prevent unhandled rejections if an earlier item in the batch rejects first.
        promise.catch(() => {});
        batch.push({ reqOffset, reqLength, promise });
        cursor += reqLength;
      }

      try {
        for (const item of batch) {
          const part = await item.promise;
          assertNotCancelled();
          if (part.offset !== offset) {
            throw new Error('FILE_TRANSFER_OFFSET_MISMATCH');
          }
          await options.writeChunk(offset, part.data, part.chunkSha256, meta);
          const decodedBytes = Math.floor((part.data.length * 3) / 4) -
            (part.data.endsWith('==') ? 2 : part.data.endsWith('=') ? 1 : 0);
          offset += decodedBytes;
          consecutiveRetries = 0;
          if (watchdog(offset) === 'stalled') {
            throw new Error('FILE_TRANSFER_STALLED');
          }
          report('active');
          if (control.isPaused) break;
        }
      } catch (error) {
        assertNotCancelled();
        if (isRetryableTransferError(error)) {
          // Re-verify download session is still alive inside bounded retry protection.
          await recoverDownloadWithResume(error);
          report('active');
          continue;
        }
        throw error;
      }
    }

    assertNotCancelled();
    report('verifying');
    const { savedPath } = await options.commitDownload(meta);
    await options.invoke({ action: 'finalize', transferId }).catch(() => {});
    report('completed');
    return {
      transferId,
      state: 'completed',
      fileName: meta.fileName,
      size: meta.size,
      sha256: meta.sha256,
      savedPath,
    };
  } catch (error) {
    if (control.isCancelled) {
      void options.invoke({ action: 'cancel', transferId }).catch(() => {});
      await options.discardLocalPartial?.().catch(() => {});
      report('cancelled');
      throw new Error('FILE_TRANSFER_CANCELLED');
    }
    report('failed');
    throw error;
  }
}
