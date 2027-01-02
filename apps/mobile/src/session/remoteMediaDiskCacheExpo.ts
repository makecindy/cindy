import { Platform } from 'react-native';
import { Directory, File, Paths } from "expo-file-system";
import { isCanonicalBase64, isLooseBase64Chars, parseBase64DataUrl } from "@cindy/maker-shared";
import { PEER_FILE_DISK_RESERVE_BYTES, releasePeerMedia } from '@/device-link/peerFileRegistry';

import {
  extOfMime,
  type RemoteMediaDiskCacheIO,
} from "@/session/remoteMediaDiskCache";

const CACHE_DIR_NAME = "remote-media";
const INDEX_FILE_NAME = "index.json";
const INDEX_TMP_NAME = "index.json.tmp";
const SHARE_TMP_DIR_NAME = "remote-media-share";
const activeDirectShareDownloads = new Set<string>();

async function downloadCancellable(
  url: string,
  target: File,
  signal: AbortSignal,
  maxBytes?: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<File> {
  const FileSystem = await import("expo-file-system/legacy");
  let rejectStopped: (reason: Error) => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const task = FileSystem.createDownloadResumable(url, target.uri, {}, (progress) => {
    if (!signal.aborted) onProgress?.(progress.totalBytesWritten, progress.totalBytesExpectedToWrite);
    if (
      maxBytes !== undefined &&
      (progress.totalBytesWritten > maxBytes || progress.totalBytesExpectedToWrite > maxBytes)
    ) {
      rejectStopped(new Error('PREVIEW_TOO_LARGE'));
      void task.cancelAsync().catch(() => undefined);
    }
  });
  const stop = () => {
    rejectStopped(new Error("DOWNLOAD_CANCELLED"));
    void task.cancelAsync().catch(() => undefined);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) throw new Error("DOWNLOAD_CANCELLED");
    const result = await Promise.race([task.downloadAsync(), stopped]);
    if (!result || result.status < 200 || result.status >= 300 || result.status === 206)
      throw new Error("DOWNLOAD_FAILED");
    return target;
  } catch (error) {
    await task.cancelAsync().catch(() => undefined);
    await FileSystem.deleteAsync(target.uri, { idempotent: true }).catch(
      () => undefined,
    );
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function downloadRemoteFileRange(
  url: string,
  start: number,
  end: number,
  size: number,
  signal?: AbortSignal,
  onProgress?: (loaded: number) => void,
): Promise<Uint8Array | 'unsupported' | null> {
  if (signal?.aborted) return null;
  const FileSystem = await import("expo-file-system/legacy");
  const dir = new Directory(Paths.cache, SHARE_TMP_DIR_NAME);
  dir.create({ intermediates: true, idempotent: true });
  const target = new File(dir, `range-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const length = end - start + 1;
  let oversized = false;
  const task = FileSystem.createDownloadResumable(url, target.uri, {
    headers: { Range: `bytes=${start}-${end}` },
    sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
  }, ({ totalBytesWritten }) => {
    if (signal?.aborted || oversized) return;
    if (totalBytesWritten > length) {
      oversized = true;
      void task.cancelAsync().catch(() => undefined);
    } else onProgress?.(totalBytesWritten);
  });
  let stop: () => void = () => undefined;
  const stopped = new Promise<null>(resolve => {
    stop = () => { resolve(null); void task.cancelAsync().catch(() => undefined); };
  });
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([task.downloadAsync(), stopped]);
    if (signal?.aborted) return null;
    if (oversized || result?.status === 200) return start === 0 && length === size && target.size === size
      ? await target.bytes() : 'unsupported';
    if (result?.status !== 206 || target.size !== length) return null;
    return await target.bytes();
  } catch {
    return oversized ? 'unsupported' : null;
  } finally {
    signal?.removeEventListener("abort", stop);
    await FileSystem.deleteAsync(target.uri, { idempotent: true }).catch(() => undefined);
  }
}

export async function copyRemoteFile(
  url: string,
  target: File,
  signal?: AbortSignal,
  maxBytes?: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<File> {
  if (url.startsWith("file://")) {
    const source = new File(url);
    if (maxBytes !== undefined && source.size > maxBytes) throw new Error('PREVIEW_TOO_LARGE');
    await source.copy(target);
    return target;
  }
  if (url.startsWith("data:")) {
    const videoData = parseBase64DataUrl(url, /^data:video\/[\w.+-]+;base64$/i, {
      allowEmpty: true,
      allowLineTerminators: true,
    });
    if (videoData) {
      const base64 = videoData.payload;
      const bytes = Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
      if (bytes > Math.min(maxBytes ?? Infinity, 64 * 1024 * 1024)
        || !isCanonicalBase64(base64)) throw new Error("INVALID_INLINE_FILE");
      if (signal?.aborted) throw new Error("DOWNLOAD_CANCELLED");
      const FileSystem = await import("expo-file-system/legacy");
      await FileSystem.writeAsStringAsync(target.uri, base64, { encoding: FileSystem.EncodingType.Base64 });
      return target;
    }
    const parsed = parseBase64DataUrl(url, /^data:[\w.+-]+\/[\w.+-]+;base64$/, {
      allowEmpty: true,
    });
    if (
      !parsed
      || parsed.payload.length > 1024 * 1024
      || !isLooseBase64Chars(parsed.payload, { allowEmpty: true })
    )
      throw new Error("INVALID_INLINE_FILE");
    target.writeSync(Uint8Array.from(atob(parsed.payload), (char) => char.charCodeAt(0)));
    return target;
  }
  if (signal || maxBytes !== undefined || onProgress) return downloadCancellable(url, target, signal ?? new AbortController().signal, maxBytes, onProgress);
  return File.downloadFileAsync(url, target, { idempotent: true });
}

export async function retainRemoteFilePreview(url: string, mimeType: string, fileName: string) {
  if (!url.startsWith('file://') && !url.startsWith('data:')) return { uri: url, release() {} };
  const uri = await downloadRemoteMediaShareTemp(url, mimeType, fileName);
  if (!uri) throw new Error('PREVIEW_CACHE_FAILED');
  return {
    uri,
    release() {
      try { const file = new File(uri); if (file.exists) file.delete(); } catch { }
    },
  };
}

export async function downloadRemoteMediaShareTemp(
  url: string,
  mimeType: string,
  fileName?: string,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
  options?: { preview: true },
): Promise<string | null> {
  let ownedDownload: File | undefined;
  try {
    if (signal?.aborted) return null;
    const directDownload = Platform.OS === 'android' && !options?.preview && !signal && !onProgress && /^https?:\/\//i.test(url);
    const root = new Directory(Paths.cache, SHARE_TMP_DIR_NAME);
    const dir = directDownload ? new Directory(root, 'direct-downloads') : root;
    dir.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const safeName = fileName?.replace(/[\\/:*?"<>|]/g, "_").trim();
    let target: File;
    if (safeName) {
      const sub = new Directory(dir, unique);
      sub.create({ intermediates: true, idempotent: true });
      target = new File(sub, safeName);
    } else {
      target = new File(dir, `share-${unique}.${extOfMime(mimeType)}`);
    }
    if (directDownload) {
      if (activeDirectShareDownloads.has(target.uri)) return null;
      target.create({ overwrite: false });
      ownedDownload = target;
      activeDirectShareDownloads.add(target.uri);
    }
    const budget = options?.preview ? previewDiskBudget() : undefined;
    const file = await copyRemoteFile(url, target, signal, budget, onProgress);
    if (signal?.aborted || (budget !== undefined && file.size > budget)) {
      if (file.exists) file.delete();
      return null;
    }
    return file.exists ? file.uri : null;
  } catch {
    try { if (ownedDownload?.exists) ownedDownload.delete(); } catch { }
    return null;
  } finally {
    if (ownedDownload) activeDirectShareDownloads.delete(ownedDownload.uri);
    if (url.startsWith('file://')) releasePeerMedia(url);
  }
}

export async function downloadRemoteMediaAsDataUri(
  url: string,
  mimeType: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  return withDownloadedRemoteMediaFile(
    url,
    mimeType,
    maxBytes,
    async (file) => {
      const base64 = await file.base64();
      return base64 ? `data:${mimeType};base64,${base64}` : null;
    },
    signal,
  );
}

function previewDiskBudget(): number {
  const free = Paths.availableDiskSpace;
  return Number.isFinite(free) ? Math.max(0, free - PEER_FILE_DISK_RESERVE_BYTES) : Infinity;
}

function releaseFileOnAbort(file: File, lifetime: AbortSignal) {
  const release = () => {
    try { file.delete(); } catch { }
  };
  lifetime.addEventListener('abort', release, { once: true });
}

export async function withDownloadedRemoteMediaFile<T>(
  url: string,
  mimeType: string,
  maxBytes: number | undefined,
  read: (file: File) => Promise<T | null>,
  signal?: AbortSignal,
  onTooLarge?: () => void,
  options?: { allowEmpty?: boolean; expectedBytes?: number; retainUntil?: (result: T) => AbortSignal | undefined },
): Promise<T | null> {
  const dir = new Directory(Paths.cache, SHARE_TMP_DIR_NAME);
  let target: File | null = null;
  try {
    if (signal?.aborted) return null;
    dir.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    target = new File(dir, `res-${unique}.${extOfMime(mimeType)}`);
    const budget = maxBytes ?? previewDiskBudget();
    const expected = options?.expectedBytes;
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) return null;
    if (expected !== undefined && expected > budget) throw new Error('PREVIEW_TOO_LARGE');
    const file = await copyRemoteFile(url, target, signal, budget);
    const size = file.size ?? 0;
    if (signal?.aborted || !Number.isSafeInteger(size) || size < 0 || (size === 0 && !options?.allowEmpty)) return null;
    if (expected !== undefined && expected !== size) return null;
    if (size > budget) {
      onTooLarge?.();
      return null;
    }
    const result = await read(file);
    if (signal?.aborted || result === null) return null;
    const lifetime = options?.retainUntil?.(result);
    if (lifetime?.aborted) return null;
    if (lifetime) {
      releaseFileOnAbort(file, lifetime);
      target = null;
    }
    return result;
  } catch (error) {
    if (error instanceof Error && error.message === 'PREVIEW_TOO_LARGE') onTooLarge?.();
    return null;
  } finally {
    if (url.startsWith('file://')) releasePeerMedia(url);
    try {
      target?.delete();
    } catch {
    }
  }
}

export function deleteRemoteMediaCacheNamespace(namespace: 'chat-files'): void {
  const dir = new Directory(Paths.cache, CACHE_DIR_NAME, namespace);
  if (dir.exists) dir.delete();
}

export function createExpoRemoteMediaDiskCacheIO(namespace?: string): RemoteMediaDiskCacheIO {
  if (namespace && !/^(?:(?:files|agent-net|mcp-app-files)-[a-f0-9]{64}|chat-files)$/.test(namespace)) throw new Error('INVALID_CACHE_NAMESPACE');
  const root = new Directory(Paths.cache, CACHE_DIR_NAME);
  const dir = namespace ? new Directory(root, namespace) : root;
  return {
    ensureDir() {
      dir.create({ intermediates: true, idempotent: true });
    },
    async readIndexText() {
      const file = new File(dir, INDEX_FILE_NAME);
      if (!file.exists) return null;
      return file.text();
    },
    writeIndexText(text) {
      const tmp = new File(dir, INDEX_TMP_NAME);
      tmp.writeSync(text);
      tmp.moveSync(new File(dir, INDEX_FILE_NAME), { overwrite: true });
    },
    fileExists(name) {
      return new File(dir, name).exists;
    },
    fileSize(name) {
      return new File(dir, name).size ?? -1;
    },
    fileUri(name) {
      return new File(dir, name).uri;
    },
    deleteFile(name) {
      const file = new File(dir, name);
      if (file.exists) file.delete();
    },
    async writeFileBase64(name, base64) {
      const tmp = new File(dir, `${name}.wb.tmp`);
      try {
        const FileSystem = await import("expo-file-system/legacy");
        await FileSystem.writeAsStringAsync(tmp.uri, base64, {
          encoding: FileSystem.EncodingType.Base64,
        });
        const size = tmp.size ?? 0;
        if (size < 0) {
          if (tmp.exists) tmp.delete();
          return null;
        }
        tmp.moveSync(new File(dir, name), { overwrite: true });
        return size;
      } catch {
        try {
          if (tmp.exists) tmp.delete();
        } catch {
        }
        return null;
      }
    },
    async download(url, name, expectedSize) {
      const tmp = new File(dir, `${name}.dl.tmp`);
      try {
        const downloaded = await copyRemoteFile(url, tmp);
        const size = downloaded.size ?? -1;
        if (!downloaded.exists || size < 0 || (size === 0 && expectedSize !== 0) ||
            (expectedSize !== undefined && size !== expectedSize)) {
          if (tmp.exists) tmp.delete();
          return null;
        }
        tmp.moveSync(new File(dir, name), { overwrite: true });
        return size;
      } catch {
        try {
          if (tmp.exists) tmp.delete();
        } catch {
        }
        return null;
      }
    },
    listFiles() {
      return dir
        .list()
        .filter((item): item is File => item instanceof File)
        .map((file) => file.name)
        .filter((name) => name !== INDEX_FILE_NAME && name !== INDEX_TMP_NAME);
    },
  };
}
