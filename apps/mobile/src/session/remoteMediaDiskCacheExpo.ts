import { Platform } from 'react-native';
import { Directory, File, Paths } from "expo-file-system";
import { isCanonicalBase64, isLooseBase64Chars, parseBase64DataUrl } from "@cindy/maker-shared";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { MediaDownloadAuthorizationError } from './attachmentFailure';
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
const RESUME_MAX_ENTRIES = 8;
const RESUME_TTL_MS = 15 * 60_000;
const DOWNLOAD_RANGE_BYTES = 8 * 1024 * 1024;
const RESUME_APPEND_CHUNK_BYTES = 1024 * 1024;

export interface ShareTempDownloadOptions {
  resumeKey?: string;
  expectedSize?: number;
  maxRetries?: number;
  reportAuthorizationFailure?: boolean;
  preview?: true;
}

interface ResumableDownloadState {
  tempUri: string;
  bytesWritten: number;
  expectedSize?: number;
  owner: MobileAuthOwnerGeneration;
  savedAt: number;
}

const rejectedDownloadUrls = new WeakMap<MobileAuthOwnerGeneration, Set<string>>();
const pendingResumes = new Map<string, ResumableDownloadState>();
let ownerSubscriptionInstalled = false;

async function deleteUriQuietly(uri: string) {
  try {
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
  }
}

function isOwnerActive(owner: MobileAuthOwnerGeneration): boolean {
  return !owner.switching && isMobileAuthOwnerCurrent(owner);
}

function prunePendingResumes(now = Date.now()) {
  for (const [key, entry] of [...pendingResumes]) {
    if (now - entry.savedAt > RESUME_TTL_MS || !isOwnerActive(entry.owner)) {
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

function ensureOwnerSubscription() {
  if (ownerSubscriptionInstalled) return;
  ownerSubscriptionInstalled = true;
  subscribeMobileAuthOwner(() => {
    prunePendingResumes();
  });
}

async function discardPendingResume(key: string) {
  const entry = pendingResumes.get(key);
  if (!entry) return;
  pendingResumes.delete(key);
  await deleteUriQuietly(entry.tempUri);
}

function savePendingResume(key: string, state: ResumableDownloadState) {
  ensureOwnerSubscription();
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

function isAuthExpiredStatus(status: number): boolean {
  return status === 401 || status === 403;
}

async function appendPartToFile(baseUri: string, partUri: string, offset: number): Promise<boolean> {
  const base = new File(baseUri);
  const part = new File(partUri);
  if (typeof base.open !== "function" || typeof part.open !== "function") return false;
  if (!base.exists || (base.size ?? -1) !== offset) return false;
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

async function downloadRequest(
  url: string,
  uri: string,
  signal: AbortSignal,
  range: string | undefined,
  onProgress: (loaded: number, total: number) => void,
  maxBytes?: number,
) {
  const FileSystem = await import("expo-file-system/legacy");
  if (signal.aborted) throw new Error("DOWNLOAD_CANCELLED");
  let rejectStopped: (error: Error) => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const task = FileSystem.createDownloadResumable(
    url,
    uri,
    range ? { headers: { Range: range } } : {},
    ({ totalBytesWritten, totalBytesExpectedToWrite }) => {
      if (signal.aborted) return;
      onProgress(totalBytesWritten, totalBytesExpectedToWrite);
      if (maxBytes !== undefined
        && (totalBytesWritten > maxBytes || totalBytesExpectedToWrite > maxBytes)) {
        rejectStopped(new Error("PREVIEW_TOO_LARGE"));
      }
    },
  );
  const stop = () => rejectStopped(new Error("DOWNLOAD_CANCELLED"));
  signal.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([task.downloadAsync(), stopped]);
    if (!result) throw new Error("DOWNLOAD_FAILED");
    return result;
  } catch (error) {
    await task.cancelAsync().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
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
  const owner = getMobileAuthOwner();
  const isCurrent = () => isOwnerActive(owner);
  const expectedSize = options?.expectedSize;
  const resumeKey = options?.resumeKey;
  const authorizationError = () => new MediaDownloadAuthorizationError(async () => {
    if (resumeKey && isCurrent()) await discardPendingResume(resumeKey);
  });
  const isRejectedUrl = () => options?.reportAuthorizationFailure && rejectedDownloadUrls.get(owner)?.has(url);
  if (isRejectedUrl()) throw authorizationError();
  const maxRetries = resumeKey ? Math.max(0, options?.maxRetries ?? 2) : 0;
  if (resumeKey) prunePendingResumes();
  const saved = resumeKey ? pendingResumes.get(resumeKey) : undefined;
  if (resumeKey) pendingResumes.delete(resumeKey);
  const savedFile = saved ? new File(saved.tempUri) : null;
  const validSaved = Boolean(
    saved
    && isCurrent()
    && saved.owner.accountKey === owner.accountKey
    && saved.owner.generation === owner.generation
    && saved.expectedSize === expectedSize
    && saved.bytesWritten > 0
    && (expectedSize === undefined || saved.bytesWritten < expectedSize)
    && savedFile?.exists
    && (savedFile.size ?? -1) === saved.bytesWritten,
  );
  if (saved && !validSaved) await deleteUriQuietly(saved.tempUri);
  let accumUri = validSaved && saved ? saved.tempUri : target.uri;
  let partUri = resumeKey ? `${accumUri}.part` : accumUri;
  let offset = validSaved && saved ? saved.bytesWritten : 0;
  let useRanges = Boolean(resumeKey && expectedSize !== undefined && expectedSize > 0);
  let retry = 0;
  let keepCheckpoint = false;
  let resetFromZero = false;
  try {
    for (;;) {
      if (isRejectedUrl()) {
        keepCheckpoint = offset > 0;
        throw authorizationError();
      }
      const end = useRanges && expectedSize !== undefined
        ? Math.min(offset + DOWNLOAD_RANGE_BYTES, expectedSize) - 1
        : undefined;
      let result;
      try {
        result = await downloadRequest(
          url, partUri, signal, end === undefined ? undefined : `bytes=${offset}-${end}`,
          (loaded, total) => onProgress?.(
            Math.min(offset + loaded, expectedSize ?? Infinity), expectedSize ?? total,
          ),
          maxBytes,
        );
      } catch (error) {
        if (signal.aborted || !isCurrent() || (error instanceof Error && error.message === "PREVIEW_TOO_LARGE")) throw error;
        if (retry++ < maxRetries) {
          await deleteUriQuietly(partUri);
          continue;
        }
        keepCheckpoint = true;
        throw error;
      }
      if (signal.aborted || !isCurrent()) throw new Error("DOWNLOAD_CANCELLED");
      if (isAuthExpiredStatus(result.status)) {
        keepCheckpoint = offset > 0;
        if (options?.reportAuthorizationFailure) {
          let rejected = rejectedDownloadUrls.get(owner);
          if (!rejected) rejectedDownloadUrls.set(owner, rejected = new Set());
          rejected.add(url);
          throw authorizationError();
        }
        throw new Error("DOWNLOAD_FAILED");
      }
      if (resumeKey && isRetryableDownloadStatus(result.status)) {
        if (retry++ < maxRetries) {
          await deleteUriQuietly(partUri);
          continue;
        }
        keepCheckpoint = true;
        throw new Error("DOWNLOAD_FAILED");
      }
      if (result.status === 416 && useRanges) {
        useRanges = false;
        offset = 0;
        retry = 0;
        await deleteUriQuietly(partUri);
        await deleteUriQuietly(accumUri);
        continue;
      }

      const part = new File(partUri);
      if (result.status === 206 && end !== undefined) {
        const contentRange = Object.entries(result.headers ?? {})
          .find(([name]) => name.toLowerCase() === "content-range")?.[1];
        if (contentRange !== `bytes ${offset}-${end}/${expectedSize}` || part.size !== end - offset + 1) {
          throw new Error("DOWNLOAD_FAILED");
        }
        if (offset === 0) {
          part.moveSync(new File(accumUri), { overwrite: true });
        } else {
          const base = new File(accumUri);
          if (!base.exists || (base.size ?? -1) !== offset) {
            if (!resetFromZero) {
              resetFromZero = true;
              await deleteUriQuietly(partUri);
              await deleteUriQuietly(accumUri);
              accumUri = target.uri;
              partUri = `${accumUri}.part`;
              offset = 0;
              retry = 0;
              continue;
            }
            throw new Error("DOWNLOAD_FAILED");
          }
          if (!await appendPartToFile(accumUri, partUri, offset)) throw new Error("DOWNLOAD_FAILED");
          await deleteUriQuietly(partUri);
        }
        offset = end + 1;
        if (expectedSize !== undefined && offset < expectedSize) {
          retry = 0;
          continue;
        }
      } else {
        if (result.status < 200 || result.status >= 300 || result.status === 206 || (resumeKey && result.status !== 200)
          || (expectedSize !== undefined && part.size !== expectedSize)) {
          throw new Error("DOWNLOAD_FAILED");
        }
        if (partUri !== accumUri) part.moveSync(new File(accumUri), { overwrite: true });
      }
      if (signal.aborted || !isCurrent()) throw new Error("DOWNLOAD_CANCELLED");
      if (expectedSize !== undefined && new File(accumUri).size !== expectedSize) {
        throw new Error("DOWNLOAD_FAILED");
      }
      if (accumUri !== target.uri) new File(accumUri).moveSync(target, { overwrite: true });
      return target;
    }
  } catch (error) {
    if (partUri !== accumUri) await deleteUriQuietly(partUri);
    if (resumeKey && keepCheckpoint && offset > 0 && !signal.aborted && isCurrent()) {
      savePendingResume(resumeKey, {
        tempUri: accumUri,
        bytesWritten: offset,
        expectedSize,
        owner,
        savedAt: Date.now(),
      });
    } else {
      await deleteUriQuietly(accumUri);
    }
    throw error;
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
  if (signal || maxBytes !== undefined || onProgress || options?.resumeKey || options?.reportAuthorizationFailure) {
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
    if (signal?.aborted) {
      if (options?.resumeKey) await discardPendingResume(options.resumeKey);
      return null;
    }
    const directDownload = Platform.OS === 'android' && !options?.preview && !signal && !onProgress && !options?.resumeKey && !options?.reportAuthorizationFailure && /^https?:\/\//i.test(url);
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
    const file = await copyRemoteFile(url, target, signal, budget, onProgress, options);
    if (signal?.aborted || (budget !== undefined && file.size > budget)) {
      if (file.exists) file.delete();
      return null;
    }
    return file.exists ? file.uri : null;
  } catch (error) {
    try { if (ownedDownload?.exists) ownedDownload.delete(); } catch { }
    if (error instanceof MediaDownloadAuthorizationError) throw error;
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
  if (namespace && !/^(?:(?:files|agent-net)-[a-f0-9]{64}|chat-files)$/.test(namespace)) throw new Error('INVALID_CACHE_NAMESPACE');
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
