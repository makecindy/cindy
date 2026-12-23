import { Platform } from 'react-native';
import { Directory, File, Paths } from "expo-file-system";
import { isCanonicalBase64, isLooseBase64Chars, parseBase64DataUrl } from "@cindy/maker-shared";
import { releasePeerMedia } from '@/device-link/peerFileRegistry';

import {
  extOfMime,
  type RemoteMediaDiskCacheIO,
} from "@/session/remoteMediaDiskCache";

const CACHE_DIR_NAME = "remote-media";
const INDEX_FILE_NAME = "index.json";
const INDEX_TMP_NAME = "index.json.tmp";
const SHARE_TMP_DIR_NAME = "remote-media-share";
const activeDirectShareDownloads = new Set<string>();
const RESUME_MAX_ENTRIES = 8;
const RESUME_TTL_MS = 15 * 60_000;
const RESUME_APPEND_CHUNK_BYTES = 1024 * 1024;

export interface ShareTempDownloadOptions {
  resumeKey?: string;
  expectedSize?: number;
  maxRetries?: number;
}

interface ResumableDownloadState {
  tempUri: string;
  bytesWritten: number;
  totalBytes: number;
  resumeData?: string;
  savedAt: number;
}

const pendingResumes = new Map<string, ResumableDownloadState>();

async function deleteUriQuietly(uri: string) {
  try {
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
  }
}

function prunePendingResumes(now = Date.now()) {
  for (const [key, entry] of [...pendingResumes]) {
    if (now - entry.savedAt > RESUME_TTL_MS) {
      pendingResumes.delete(key);
      void deleteUriQuietly(entry.tempUri);
    }
  }
  while (pendingResumes.size > RESUME_MAX_ENTRIES) {
    const oldest = pendingResumes.keys().next().value;
    if (oldest === undefined) break;
    const entry = pendingResumes.get(oldest);
    pendingResumes.delete(oldest);
    if (entry) void deleteUriQuietly(entry.tempUri);
  }
}

function savePendingResume(key: string, state: ResumableDownloadState) {
  const previous = pendingResumes.get(key);
  if (previous) {
    pendingResumes.delete(key);
    void deleteUriQuietly(previous.tempUri);
  }
  pendingResumes.set(key, state);
  prunePendingResumes(state.savedAt);
}

function isRetryableDownloadStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableDownloadError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (
    error.message === "DOWNLOAD_CANCELLED"
    || error.message === "PREVIEW_TOO_LARGE"
    || error.message === "DOWNLOAD_PERMANENT_FAILURE"
  ) {
    return false;
  }
  return true;
}

async function appendPartToFile(baseUri: string, partUri: string, offset: number): Promise<boolean> {
  const base = new File(baseUri);
  const part = new File(partUri);
  if (typeof base.open !== "function" || typeof part.open !== "function") return false;
  const partSize = part.size ?? 0;
  if (partSize <= 0) return false;
  const reader = part.open();
  const writer = base.open();
  try {
    let readOffset = 0;
    writer.offset = offset;
    if (writer.offset !== offset) return false;
    while (readOffset < partSize) {
      const length = Math.min(RESUME_APPEND_CHUNK_BYTES, partSize - readOffset);
      reader.offset = readOffset;
      const chunk = await reader.readBytes(length);
      if (!chunk.length) break;
      writer.writeBytesSync(chunk);
      readOffset += chunk.length;
    }
    return readOffset === partSize;
  } finally {
    reader.close();
    writer.close();
  }
}

async function downloadCancellable(
  url: string,
  target: File,
  signal: AbortSignal,
  maxBytes?: number,
  onProgress?: (loaded: number, total: number) => void,
  options?: ShareTempDownloadOptions,
): Promise<File> {
  const FileSystem = await import("expo-file-system/legacy");
  const resumeKey = options?.resumeKey;
  const expectedSize = options?.expectedSize;
  const maxRetries = resumeKey ? Math.max(0, options?.maxRetries ?? 2) : 0;
  if (resumeKey) prunePendingResumes();

  let saved = resumeKey ? pendingResumes.get(resumeKey) : undefined;
  if (resumeKey) pendingResumes.delete(resumeKey);
  let accumUri = saved?.tempUri ?? target.uri;
  let rangeResetUsed = false;

  for (let attempt = 0; ; attempt += 1) {
    if (signal.aborted) {
      await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
      throw new Error("DOWNLOAD_CANCELLED");
    }

    const useNativeResume = Boolean(resumeKey && saved?.resumeData);
    const baseOffset = resumeKey && !useNativeResume && saved && saved.bytesWritten > 0 ? saved.bytesWritten : 0;
    const attemptUri = baseOffset > 0 ? `${accumUri}.part-${attempt}` : accumUri;
    let knownTotal = expectedSize ?? saved?.totalBytes ?? 0;

    let rejectStopped: (reason: Error) => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => {
      rejectStopped = reject;
    });

    const taskOptions = baseOffset > 0
      ? { headers: { Range: `bytes=${baseOffset}-` } }
      : {};
    const task = FileSystem.createDownloadResumable(
      url,
      attemptUri,
      taskOptions,
      (progress) => {
        const deltaWritten = progress.totalBytesWritten;
        const loaded = useNativeResume ? deltaWritten : baseOffset + deltaWritten;
        const rawTotal = progress.totalBytesExpectedToWrite;
        const total = useNativeResume
          ? (rawTotal > 0 ? rawTotal : knownTotal)
          : (rawTotal > 0 ? (baseOffset + rawTotal) : knownTotal);
        if (total > 0) knownTotal = total;
        if (!signal.aborted) onProgress?.(loaded, total);
        if (maxBytes !== undefined && (loaded > maxBytes || total > maxBytes)) {
          rejectStopped(new Error("PREVIEW_TOO_LARGE"));
          void task.cancelAsync().catch(() => undefined);
        }
      },
      useNativeResume ? saved?.resumeData : undefined,
    );

    const stop = () => {
      rejectStopped(new Error("DOWNLOAD_CANCELLED"));
      void task.cancelAsync().catch(() => undefined);
    };
    signal.addEventListener("abort", stop, { once: true });

    let responseStatus: number | undefined;
    try {
      if (signal.aborted) throw new Error("DOWNLOAD_CANCELLED");
      const run = useNativeResume && typeof task.resumeAsync === "function"
        ? task.resumeAsync()
        : task.downloadAsync();
      const result = await Promise.race([run, stopped]);
      if (!result) throw new Error("DOWNLOAD_FAILED");
      responseStatus = result.status;

      if (baseOffset > 0 && result.status === 416 && !rangeResetUsed) {
        rangeResetUsed = true;
        await FileSystem.deleteAsync(attemptUri, { idempotent: true }).catch(() => undefined);
        await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
        saved = undefined;
        accumUri = target.uri;
        attempt -= 1;
        continue;
      }

      if (baseOffset > 0 && result.status === 206) {
        const header = Object.entries(result.headers ?? {}).find(([name]) => name.toLowerCase() === "content-range")?.[1];
        const partSize = new File(attemptUri).size;
        const total = expectedSize ?? knownTotal;
        const appended = partSize > 0 && total === baseOffset + partSize
          && header === `bytes ${baseOffset}-${total - 1}/${total}`
          && await appendPartToFile(accumUri, attemptUri, baseOffset);
        await FileSystem.deleteAsync(attemptUri, { idempotent: true }).catch(() => undefined);
        if (!appended) {
          await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
          saved = undefined;
          accumUri = target.uri;
          if (!rangeResetUsed) {
            rangeResetUsed = true;
            attempt -= 1;
            continue;
          }
          throw new Error("DOWNLOAD_FAILED");
        }
      } else if (baseOffset > 0 && result.status === 200) {
        const partFile = new File(attemptUri);
        const accumFile = new File(accumUri);
        partFile.moveSync(accumFile, { overwrite: true });
      } else if (result.status < 200 || result.status >= 300) {
        if (!isRetryableDownloadStatus(result.status)) {
          throw new Error("DOWNLOAD_PERMANENT_FAILURE");
        }
        throw new Error("DOWNLOAD_FAILED");
      }

      const finalFile = new File(accumUri);
      const finalSize = finalFile.size ?? -1;
      if (expectedSize !== undefined && finalSize !== expectedSize) {
        await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
        throw new Error("DOWNLOAD_PERMANENT_FAILURE");
      }
      if (accumUri !== target.uri) {
        finalFile.moveSync(target, { overwrite: true });
      }
      return target;
    } catch (error) {
      const cancelled = signal.aborted || (error instanceof Error && error.message === "DOWNLOAD_CANCELLED");
      const tooLarge = error instanceof Error && error.message === "PREVIEW_TOO_LARGE";
      const permanent = error instanceof Error && error.message === "DOWNLOAD_PERMANENT_FAILURE";
      if (cancelled || tooLarge || permanent) {
        await task.cancelAsync().catch(() => undefined);
        if (attemptUri !== accumUri) {
          await FileSystem.deleteAsync(attemptUri, { idempotent: true }).catch(() => undefined);
        }
        await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
        throw permanent ? new Error("DOWNLOAD_FAILED") : error;
      }

      if (attemptUri !== accumUri) {
        await FileSystem.deleteAsync(attemptUri, { idempotent: true }).catch(() => undefined);
      }
      if (responseStatus !== undefined && baseOffset === 0) {
        await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
        saved = undefined;
        accumUri = target.uri;
        if (attempt < maxRetries) continue;
        throw error;
      }
      const nextWritten = new File(accumUri).size ?? 0;
      let resumeData: string | undefined;
      if (resumeKey && baseOffset === 0 && nextWritten > 0 && typeof task.savable === "function") {
        try {
          resumeData = task.savable()?.resumeData || undefined;
        } catch {
          resumeData = undefined;
        }
      }
      if (resumeKey && nextWritten > 0 && isRetryableDownloadError(error)) {
        saved = {
          tempUri: accumUri,
          bytesWritten: nextWritten,
          totalBytes: knownTotal,
          ...(resumeData ? { resumeData } : {}),
          savedAt: Date.now(),
        };
        if (attempt < maxRetries) continue;
        savePendingResume(resumeKey, saved);
        throw error;
      }

      await task.cancelAsync().catch(() => undefined);
      await FileSystem.deleteAsync(accumUri, { idempotent: true }).catch(() => undefined);
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

export async function copyRemoteFile(
  url: string,
  target: File,
  signal?: AbortSignal,
  maxBytes?: number,
  onProgress?: (loaded: number, total: number) => void,
  options?: ShareTempDownloadOptions,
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
  if (signal || maxBytes !== undefined || onProgress || options?.resumeKey) {
    return downloadCancellable(url, target, signal ?? new AbortController().signal, maxBytes, onProgress, options);
  }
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
  options?: ShareTempDownloadOptions,
): Promise<string | null> {
  let ownedDownload: File | undefined;
  try {
    if (signal?.aborted) return null;
    const directDownload = Platform.OS === 'android' && !signal && !onProgress && !options?.resumeKey && /^https?:\/\//i.test(url);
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
    const file = await copyRemoteFile(url, target, signal, undefined, onProgress, options);
    if (signal?.aborted) {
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

export async function withDownloadedRemoteMediaFile<T>(
  url: string,
  mimeType: string,
  maxBytes: number,
  read: (file: File) => Promise<T | null>,
  signal?: AbortSignal,
  onTooLarge?: () => void,
  options?: { allowEmpty?: boolean },
): Promise<T | null> {
  const dir = new Directory(Paths.cache, SHARE_TMP_DIR_NAME);
  let target: File | null = null;
  try {
    if (signal?.aborted) return null;
    dir.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    target = new File(dir, `res-${unique}.${extOfMime(mimeType)}`);
    const file = await copyRemoteFile(url, target, signal, maxBytes);
    const size = file.size ?? 0;
    if (signal?.aborted || size < 0 || (size === 0 && !options?.allowEmpty)) return null;
    if (size > maxBytes) {
      onTooLarge?.();
      return null;
    }
    const result = await read(file);
    return signal?.aborted ? null : result;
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

export function createExpoRemoteMediaDiskCacheIO(namespace?: string): RemoteMediaDiskCacheIO {
  if (namespace && !/^(?:files|agent-net)-[a-f0-9]{64}$/.test(namespace)) throw new Error('INVALID_CACHE_NAMESPACE');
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
