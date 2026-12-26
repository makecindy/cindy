import type { FilePeerVideoCompat } from './filePeer.js';
import { validFileVersion } from './fileTransferPolicy';

export const FILE_INLINE_MAX_BYTES = 64 * 1024;

export function originalFileCacheUrl(url: string): string {
  if (!url.startsWith('xdt-file://') || url.includes('\0')) return url;
  try {
    const ref = new URL(url);
    if (ref.hash || ref.username || ref.password || ref.port) return url;
    if (!ref.host && !ref.search && ref.pathname.startsWith('/'))
      return 'xdt-file://open?path=' + encodeURIComponent(decodeURIComponent(ref.pathname));
    if (!['local', 'open'].includes(ref.host) || (ref.pathname && ref.pathname !== '/')) return url;
    for (const key of ref.searchParams.keys()) if (!['path', 'baseDir', 'maxBytes'].includes(key)) return url;
    const paths = ref.searchParams.getAll('path');
    if (paths.length === 1 && paths[0]?.startsWith('/')) return 'xdt-file://open?path=' + encodeURIComponent(paths[0]);
  } catch {}
  return url;
}

export interface DeviceFileResult {
  ossKey: string;
  size: number;
  mimeType: string;
  inlineBase64?: string;
  transferRequired?: boolean;
  playbackBase64?: string;
  playbackOffset?: number;
  playbackPreview?: 'mobile' | 'compact';
  version?: string;
  supportsFileExport?: true;
}

export type MediaFileExportRequest =
  | { action: 'start'; version: string }
  | { action: 'status' | 'accept' | 'cancel'; transferId: string };

export interface MediaFileExportProgress {
  transferId: string;
  uploaded: number;
}

export function assertFileReadActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
}

export async function readDeviceFile<T extends DeviceFileResult>(options: {
  prepare(cacheValidation?: boolean): Promise<DeviceFileResult>;
  peer(metadata: DeviceFileResult): Promise<T | null>;
  peerStream?(metadata: DeviceFileResult): Promise<T | null>;
  fallback(prepared: DeviceFileResult): Promise<DeviceFileResult>;
  isFallbackPreview?(result: DeviceFileResult): boolean;
  inline?(): Promise<DeviceFileResult>;
  revalidate?(): Promise<DeviceFileResult>;
  inlineCache?: {
    read(metadata: DeviceFileResult): Promise<DeviceFileResult | null>;
    store(result: DeviceFileResult): Promise<void>;
  };
  cacheFirst?: {
    read(): Promise<DeviceFileResult | T | null>;
    retain?(result: DeviceFileResult | T): Promise<void>;
  };
  stream?: boolean;
  peerResultIsTransient?: boolean;
  signal?: AbortSignal;
  isCurrent?(): boolean;
  discard?(result: DeviceFileResult | T): Promise<void> | void;
}): Promise<DeviceFileResult | T> {
  const active = () =>
    !options.signal?.aborted && options.isCurrent?.() !== false;
  const assertActive = () => {
    if (!active()) throw new Error("FILE_PEER_CANCELLED");
  };
  const discardCancelled = async (result: DeviceFileResult | T): Promise<never> => {
    try {
      await options.discard?.(result);
    } finally {
      throw new Error("FILE_PEER_CANCELLED");
    }
  };
  assertActive();
  if (options.cacheFirst) {
    const cached = await options.cacheFirst.read().catch(() => null);
    if (!active()) return discardCancelled(cached ?? { ossKey: '', size: 0, mimeType: '' });
    if (cached) {
      const { retain } = options.cacheFirst;
      void Promise.resolve().then(async () => {
        assertActive();
        const metadata = await options.prepare(true);
        if (!active()) return discardCancelled(metadata);
        if (validFileVersion(cached.version) && metadata.version === cached.version && metadata.size === cached.size) {
          if (metadata.ossKey) await options.discard?.(metadata);
          return;
        }
        const fresh = await readDeviceFile({ ...options, cacheFirst: undefined, prepare: async () => metadata });
        try { await retain?.(fresh); }
        finally { await options.discard?.(fresh); }
      }).catch(() => { });
      return cached;
    }
  }
  let prepared = await options.prepare();
  if (!active()) return discardCancelled(prepared);
  const isMediaStream = (file: DeviceFileResult) => options.stream && /^(audio|video)\//i.test(file.mimeType);
  if (!isMediaStream(prepared) && validFileVersion(prepared.version) && prepared.size <= FILE_INLINE_MAX_BYTES) {
    if (prepared.transferRequired === true && options.inline) {
      const cached = await options.inlineCache?.read(prepared).catch(() => null);
      if (!active()) return discardCancelled(cached ?? prepared);
      if (cached) return cached;
      prepared = await options.inline();
      if (!active()) return discardCancelled(prepared);
    }
    if (typeof prepared.inlineBase64 === 'string') {
      await options.inlineCache?.store(prepared).catch(() => undefined);
      if (!active()) return discardCancelled(prepared);
    }
  }
  const mediaStream = isMediaStream(prepared);
  const inlineMediaStream = mediaStream && !prepared.ossKey &&
    typeof prepared.inlineBase64 === "string";
  if (prepared.transferRequired !== true && !inlineMediaStream) return prepared;
  if (/^(audio|video)\//i.test(prepared.mimeType) && prepared.transferRequired === true && options.peerStream) {
    const direct = await options.peerStream(prepared);
    if (direct && !active()) return discardCancelled(direct);
    assertActive();
    if (direct) return direct;
  }
  const needsFallback = mediaStream || (options.stream && options.peerResultIsTransient);
  if (prepared.playbackPreview && !needsFallback) {
    if (!options.revalidate) throw new Error('FILE_PEER_CHANGED');
    prepared = await options.revalidate();
    if (!active()) return discardCancelled(prepared);
    if (prepared.playbackPreview) throw new Error('FILE_PEER_CHANGED');
    if (prepared.transferRequired !== true) return prepared;
  }
  const direct = needsFallback ? null : await options.peer(prepared);
  if (direct && !active()) return discardCancelled(direct);
  else assertActive();
  if (direct) {
    if (direct.mimeType === 'application/octet-stream' && validFileVersion(prepared.version) &&
      direct.version === prepared.version && direct.size === prepared.size &&
      /^(audio|video)\//i.test(prepared.mimeType)) direct.mimeType = prepared.mimeType;
    return direct;
  }
  const result = await options.fallback(prepared);
  if (!active()) return discardCancelled(result);
  if (options.isFallbackPreview?.(result)) return result;
  if (!mediaStream && !result.version && validFileVersion(prepared.version) && options.revalidate) {
    try {
      const after = await options.revalidate();
      assertActive();
      if (after.version !== prepared.version || after.size !== prepared.size || result.size !== prepared.size)
        throw new Error('FILE_PEER_CHANGED');
      return { ...result, version: prepared.version, mimeType: prepared.mimeType };
    } catch (error) { await options.discard?.(result); throw error; }
  }
  return result;
}

export function createDeviceFileOperations(
  invoke: <T>(args: Record<string, unknown>) => Promise<T>,
) {
  return {
    listDir: <T>(args: Record<string, unknown>) =>
      invoke<T>({ ...args, op: "listDir" }),
    readFile: <T>(args: Record<string, unknown>) =>
      invoke<T>({ ...args, op: "readFile" }),
  };
}

export interface ExportDeviceFileOptions {
  videoCompat?: FilePeerVideoCompat;
  reusable?: boolean;
  skipCache?: boolean;
}

export async function withFileExportCancel<T>(
  signal: AbortSignal | undefined,
  cancel: () => Promise<unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const notify = () => {
    void Promise.resolve().then(cancel).catch(() => undefined);
  };
  if (signal?.aborted) notify();
  assertFileReadActive(signal);
  signal?.addEventListener("abort", notify, { once: true });
  try {
    return await run();
  } catch (error) {
    assertFileReadActive(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", notify);
  }
}

export async function exportDeviceFile(
  invoke: <T>(args: Record<string, unknown>) => Promise<T>,
  workdir: string,
  relPath: string,
  signal?: AbortSignal,
  onProgress?: (uploaded: number, total: number) => void,
  options?: ExportDeviceFileOptions,
): Promise<DeviceFileResult> {
  assertFileReadActive(signal);
  const start = await invoke<{
    ok: boolean;
    transferId: string;
    subscriptionId?: string;
    size: number;
    message?: string;
  }>({
    op: "exportFileStart",
    workdir,
    relPath,
    ...(options?.videoCompat ? { videoCompat: options.videoCompat } : {}),
    ...(options?.reusable ? { reusable: true } : {}),
    ...(options?.skipCache ? { skipCache: true } : {}),
  });
  if (!start.ok) {
    assertFileReadActive(signal);
    throw new Error(start.message ?? "FILE_EXPORT_FAILED");
  }
  return withFileExportCancel(
    signal,
    () =>
      invoke({
        op: "exportFileCancel",
        workdir,
        transferId: start.transferId,
        ...(start.subscriptionId ? { subscriptionId: start.subscriptionId } : {}),
      }),
    async () => {
      const deadline = Date.now() + 30 * 60_000;
      for (;;) {
        assertFileReadActive(signal);
        const status = await invoke<{
          ok: boolean;
          state: string;
          key?: string;
          message?: string;
          size?: number;
          uploaded?: number;
          mimeType?: string;
        }>({ op: "exportFileStatus", workdir, transferId: start.transferId });
        assertFileReadActive(signal);
        if (!status.ok || status.state === "error")
          throw new Error(status.message ?? "FILE_EXPORT_FAILED");
        const totalSize =
          typeof status.size === "number" && Number.isFinite(status.size) && status.size > 0
            ? status.size
            : start.size;
        if (
          status.state === "uploading" &&
          typeof status.uploaded === "number" &&
          Number.isFinite(status.uploaded) &&
          totalSize > 0
        )
          onProgress?.(
            Math.min(Math.max(0, status.uploaded), totalSize),
            totalSize,
          );
        if (status.state === "done" && status.key)
          return {
            ossKey: status.key,
            size: totalSize,
            mimeType:
              typeof status.mimeType === "string" && status.mimeType.length > 0
                ? status.mimeType
                : "application/octet-stream",
          };
        if (Date.now() > deadline) throw new Error("FILE_EXPORT_TIMEOUT");
        await new Promise<void>((resolve) => setTimeout(resolve, 700));
      }
    },
  );
}

export function createFileReadQueue() {
  const tails = new Map<string, Promise<void>>();
  return function run<T>(key: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let started = false;
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(() => {
      assertFileReadActive(signal);
      started = true;
      return operation();
    });
    const tail = result.then(() => {}, () => {});
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    if (!signal) return result;
    return new Promise<T>((resolve, reject) => {
      const abort = () => { if (!started) reject(new Error('FILE_PEER_CANCELLED')); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  };
}
