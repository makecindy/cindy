import { randomUUID } from 'node:crypto';
import type { DeviceFileResult, MediaFileExportProgress } from '@cindy/device-link';

const POLL_MS = 5_000;
const LEASE_MS = 60_000;
const STALL_MS = 90_000;
const MAX_DURATION_MS = 30 * 60_000;

interface ExportSource {
  peer: string;
  metadata: DeviceFileResult;
  assertCurrent(): void;
  verify(): Promise<void>;
  upload(signal: AbortSignal, onProgress: (bytes: number) => void): Promise<{ key: string; size: number }>;
  discard(key: string): void;
  onRevoke(cancel: () => void): () => void;
}

interface ExportJob {
  peer: string;
  poll(): Promise<DeviceFileResult | MediaFileExportProgress>;
  accept(): Promise<void>;
  cancel(): void;
}

const jobs = new Map<string, ExportJob>();

export function mediaFileExport(peer: string, id: unknown): ExportJob {
  const job = typeof id === 'string' && jobs.get(id);
  if (!job || job.peer !== peer) throw new Error('FILE_EXPORT_UNAVAILABLE');
  return job;
}

export function startMediaFileExport(source: ExportSource): MediaFileExportProgress {
  source.assertCurrent();
  if (jobs.size >= 32) throw new Error('FILE_EXPORT_BUSY');
  const transferId = randomUUID();
  const controller = new AbortController();
  const started = Date.now();
  let lastPoll = started;
  let lastProgress = started;
  let uploaded = 0;
  let result: DeviceFileResult | undefined;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const check = () => {
    controller.signal.throwIfAborted();
    source.assertCurrent();
    const now = Date.now();
    if (now - lastPoll >= LEASE_MS || now - started >= MAX_DURATION_MS || (!result && now - lastProgress >= STALL_MS))
      throw new Error('FILE_EXPORT_TIMEOUT');
  };
  function close(accepted = false) {
    if (!jobs.delete(transferId)) return;
    clearInterval(watchdog);
    unsubscribe();
    controller.abort(new Error('FILE_PEER_CANCELLED'));
    wake?.();
    if (!accepted && result) source.discard(result.ossKey);
  }
  const cancel = () => close();
  const watchdog = setInterval(() => {
    try { check(); } catch { cancel(); }
  }, POLL_MS);
  watchdog.unref();
  const unsubscribe = source.onRevoke(cancel);
  async function poll() {
    if (wake) throw new Error('FILE_EXPORT_BUSY');
    try {
      check();
      lastPoll = Date.now();
      if (!result && !failure) await new Promise<void>(resolve => {
        const timer = setTimeout(finish, POLL_MS);
        function finish() { clearTimeout(timer); wake = undefined; resolve(); }
        wake = finish;
      });
      check();
      if (failure) throw failure;
      if (!result) return { transferId, uploaded };
      await source.verify();
      check();
      return result;
    } catch (error) {
      cancel();
      throw error;
    }
  }
  const accept = async () => {
    try {
      check();
      if (!result) throw new Error('FILE_EXPORT_UNAVAILABLE');
      await source.verify();
      check();
      close(true);
    } catch (error) {
      cancel();
      throw error;
    }
  };
  jobs.set(transferId, { peer: source.peer, poll, accept, cancel });
  void source.upload(controller.signal, bytes => {
    if (bytes > uploaded) { uploaded = bytes; lastProgress = Date.now(); }
  }).then(file => {
    try {
      check();
      if (file.size !== source.metadata.size) throw new Error('FILE_PEER_CHANGED');
      result = { ossKey: file.key, size: file.size, mimeType: source.metadata.mimeType, version: source.metadata.version };
    } catch (error) {
      source.discard(file.key);
      throw error;
    }
  }).catch(error => {
    failure = error instanceof Error ? error : new Error('FILE_EXPORT_FAILED');
  }).finally(() => wake?.());
  return { transferId, uploaded };
}
