import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { isAttachmentOssRef, parseAttachmentOssRef, isPeerAttachmentRef, parsePeerAttachmentRef } from '@cindy/device-link';
import { isPayloadDesktopLocalMediaUrl } from '@cindy/maker-shared/payload-summary';
import { extOfMime, imageMimeFromUrl, type RemoteMediaDiskCacheHit } from '@/session/remoteMediaDiskCache';

const STORAGE_KEY = 'xdt.sentAttachmentThumbs.v1';
const THUMB_DIR_NAME = 'sent-attachment-thumbs';
const KNOWN_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);
const MAX_THUMB_ENTRIES = 256;

interface ThumbEntry {
  accountKey: string;
  file: string;
  at: number;
}

export interface SentAttachmentThumbFsDeps {
  documentDirectory(): Promise<string | null>;
  copy(from: string, to: string): Promise<void>;
  remove(uri: string): Promise<void>;
  readDirectory(dir: string): Promise<string[]>;
  makeDirectory(dir: string): Promise<void>;
  statSize(uri: string): Promise<number>;
}

const defaultFsDeps: SentAttachmentThumbFsDeps = {
  async documentDirectory() {
    const FileSystem = await import('expo-file-system/legacy');
    return FileSystem.documentDirectory;
  },
  async copy(from, to) {
    const FileSystem = await import('expo-file-system/legacy');
    await FileSystem.copyAsync({ from, to });
  },
  async remove(uri) {
    const FileSystem = await import('expo-file-system/legacy');
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },
  async readDirectory(dir) {
    const FileSystem = await import('expo-file-system/legacy');
    return FileSystem.readDirectoryAsync(dir);
  },
  async makeDirectory(dir) {
    const FileSystem = await import('expo-file-system/legacy');
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
  },
  async statSize(uri) {
    const { statMobileAttachmentFileSize } = await import('@/session/mobileAttachmentUpload');
    return statMobileAttachmentFileSize(uri);
  },
};

const entries = new Map<string, ThumbEntry>();
const entriesByHash = new Map<string, ThumbEntry>();
const listeners = new Set<() => void>();
let version = 0;
let cachedDocDir: string | null = null;
let hydratePromise: Promise<void> | null = null;
let indexUnread = false;
let indexRetry: Promise<void> | null = null;
let fileSeq = 0;
let persistQueue: Promise<void> = Promise.resolve();

function bump(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}
subscribeMobileAuthOwner(bump);

function scopedKey(accountKey: string, ref: string): string {
  return JSON.stringify([accountKey, ref]);
}

function thumbDir(): string | null {
  return cachedDocDir ? `${cachedDocDir}${THUMB_DIR_NAME}` : null;
}

function contentHash(ref: string): string | undefined {
  return /^cindy-media:\/\/blobs\/([a-f0-9]{64})\.[a-z0-9]+$/.exec(ref)?.[1]
    ?? parseAttachmentOssRef(ref)?.sha256 ?? parsePeerAttachmentRef(ref)?.sha256;
}

function imageMimeForRef(ref: string): string | undefined {
  return parseAttachmentOssRef(ref)?.mimeType ?? parsePeerAttachmentRef(ref)?.mimeType
    ?? imageMimeFromUrl(ref) ?? undefined;
}

function rememberEntry(ref: string, entry: ThumbEntry): void {
  const key = scopedKey(entry.accountKey, ref);
  entries.delete(key);
  entries.set(key, entry);
  const hash = contentHash(ref);
  if (hash) {
    const hashKey = scopedKey(entry.accountKey, hash);
    entriesByHash.delete(hashKey);
    entriesByHash.set(hashKey, entry);
  }
  while (entries.size > MAX_THUMB_ENTRIES) {
    const oldest = entries.entries().next().value as [string, ThumbEntry] | undefined;
    if (!oldest) break;
    const [oldKey, oldEntry] = oldest;
    entries.delete(oldKey);
    try {
      const oldRef = (JSON.parse(oldKey) as [string, string])[1];
      const oldHash = contentHash(oldRef);
      if (oldHash) {
        const oldHashKey = scopedKey(oldEntry.accountKey, oldHash);
        if (entriesByHash.get(oldHashKey) === oldEntry) entriesByHash.delete(oldHashKey);
      }
    } catch {
    }
  }
  while (entriesByHash.size > MAX_THUMB_ENTRIES) {
    const oldestHashKey = entriesByHash.keys().next().value;
    if (oldestHashKey === undefined) break;
    entriesByHash.delete(oldestHashKey);
  }
}

export function ensureSentAttachmentThumbsHydrated(
  deps: SentAttachmentThumbFsDeps = defaultFsDeps,
): Promise<void> {
  if (!hydratePromise) {
    hydratePromise = hydrateInternal(deps).catch(() => undefined);
  }
  return hydratePromise;
}

async function hydrateInternal(deps: SentAttachmentThumbFsDeps): Promise<void> {
  cachedDocDir = await deps.documentDirectory().catch(() => null);
  const raw = await AsyncStorage.getItem(STORAGE_KEY).catch(() => undefined);
  const retrying = indexUnread;
  indexUnread = raw === undefined || (retrying && raw === null);
  if (indexUnread) return;
  const recent = [...entries];
  for (const [ossRef, entry] of parseStoredEntries(raw ?? null)) rememberEntry(ossRef, entry);
  for (const [key, entry] of recent) rememberEntry((JSON.parse(key) as [string, string])[1], entry);
  const dir = thumbDir();
  if (dir && !retrying) {
    const kept = new Set([...entries.values()].map((entry) => entry.file));
    const names = await deps.readDirectory(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!kept.has(name)) void deps.remove(`${dir}/${name}`).catch(() => undefined);
    }
  }
  bump();
}

function isThumbBackedRef(value: unknown): value is string {
  return isAttachmentOssRef(value) || isPeerAttachmentRef(value) || isPayloadDesktopLocalMediaUrl(value);
}

export async function registerSentAttachmentThumb(
  ossRef: string | undefined,
  sourceUri: string,
  deps: SentAttachmentThumbFsDeps = defaultFsDeps,
  isActive: () => boolean = () => true,
): Promise<void> {
  if (!isThumbBackedRef(ossRef) || !sourceUri) return;
  const owner = getMobileAuthOwner();
  const current = () => !!owner.accountKey && isMobileAuthOwnerCurrent(owner) && isActive();
  if (!current()) return;
  try {
    await ensureSentAttachmentThumbsHydrated(deps);
    if (indexUnread) await (indexRetry ??= hydrateInternal(deps).finally(() => { indexRetry = null; }));
    if (!current() || entries.has(scopedKey(owner.accountKey, ossRef))) return;
    const dir = thumbDir();
    if (!dir) return;
    const at = Date.now();
    fileSeq += 1;
    const mime = imageMimeForRef(ossRef);
    const file = `thumb-${at}-${fileSeq}.${mime?.startsWith('image/') ? extOfMime(mime) : extForUri(sourceUri)}`;
    await deps.makeDirectory(dir);
    if (!current()) return;
    await deps.copy(sourceUri, `${dir}/${file}`);
    if (!current()) {
      await deps.remove(`${dir}/${file}`);
      return;
    }
    rememberEntry(ossRef, { file, at, accountKey: owner.accountKey });
    schedulePersist();
    bump();
  } catch {
  }
}

export function getSentAttachmentThumbUri(ossRef: string): string | null {
  const { accountKey } = getMobileAuthOwner();
  if (!accountKey) return null;
  if (!hydratePromise) void ensureSentAttachmentThumbsHydrated();
  const dir = thumbDir();
  if (!dir) return null;
  const hash = contentHash(ossRef);
  const entry = entries.get(scopedKey(accountKey, ossRef))
    ?? (hash ? entriesByHash.get(scopedKey(accountKey, hash)) : undefined);
  return entry ? `${dir}/${entry.file}` : null;
}

export async function resolveSentAttachmentThumb(
  ref: string,
  deps: SentAttachmentThumbFsDeps = defaultFsDeps,
): Promise<RemoteMediaDiskCacheHit | null> {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey) return null;
  await ensureSentAttachmentThumbsHydrated(deps);
  if (!isMobileAuthOwnerCurrent(owner)) return null;
  const uri = getSentAttachmentThumbUri(ref);
  if (!uri) return null;
  const size = await deps.statSize(uri).catch(() => 0);
  if (size <= 0 || !isMobileAuthOwnerCurrent(owner)) return null;
  const mimeType = imageMimeForRef(ref) ?? imageMimeFromUrl(uri);
  return mimeType?.startsWith('image/') ? { uri, size, mimeType } : null;
}

export function applySentAttachmentThumbOverlay<
  T extends { kind: string; uri?: string; previewable: boolean },
>(item: T): T {
  if (item.kind !== 'image' || item.previewable || !item.uri
    || !(isAttachmentOssRef(item.uri) || isPeerAttachmentRef(item.uri))) {
    return item;
  }
  const local = getSentAttachmentThumbUri(item.uri);
  return local ? { ...item, uri: local, previewable: true } : item;
}

export function subscribeSentAttachmentThumbs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSentAttachmentThumbsVersion(): number {
  return version;
}

const ignoreChanges = () => () => {};
const inactiveVersion = () => 0;

export function useSentAttachmentThumbsVersion(enabled = true): number {
  const snapshot = enabled ? getSentAttachmentThumbsVersion : inactiveVersion;
  return useSyncExternalStore(enabled ? subscribeSentAttachmentThumbs : ignoreChanges, snapshot, snapshot);
}

export function useSentAttachmentThumbUri(ref?: string | null): string | null {
  const snapshot = () => ref ? getSentAttachmentThumbUri(ref) : null;
  return useSyncExternalStore(ref ? subscribeSentAttachmentThumbs : ignoreChanges, snapshot, snapshot);
}

function extForUri(uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  const dotIdx = clean.lastIndexOf('.');
  const ext = dotIdx >= 0 ? clean.slice(dotIdx + 1).toLowerCase() : '';
  return KNOWN_EXTS.has(ext) ? ext : 'jpg';
}

function parseStoredEntries(raw: string | null): Array<[string, ThumbEntry]> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Array<[string, ThumbEntry]> = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (
        typeof record.ossRef === 'string'
        && record.ossRef.length > 0
        && typeof record.file === 'string'
        && record.file.length > 0
        && typeof record.at === 'number'
        && Number.isFinite(record.at)
        && typeof record.accountKey === 'string'
        && record.accountKey.length > 0
      ) {
        out.push([record.ossRef, { file: record.file, at: record.at, accountKey: record.accountKey }]);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function schedulePersist(): void {
  if (indexUnread) return;
  const snapshot = [...entries.entries()].map(([key, entry]) => ({
    ossRef: (JSON.parse(key) as [string, string])[1],
    accountKey: entry.accountKey,
    file: entry.file,
    at: entry.at,
  }));
  persistQueue = persistQueue
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot)))
    .catch(() => undefined);
}

export const __testing = {
  storageKey: STORAGE_KEY,
  thumbDirName: THUMB_DIR_NAME,
  flushPersist(): Promise<void> {
    return persistQueue;
  },
  reset(): void {
    entries.clear();
    entriesByHash.clear();
    listeners.clear();
    version = 0;
    cachedDocDir = null;
    hydratePromise = null;
    indexUnread = false;
    indexRetry = null;
    fileSeq = 0;
    persistQueue = Promise.resolve();
  },
};
