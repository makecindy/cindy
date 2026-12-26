import { createFilePreviewQueue } from "./filePreviewQueue";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { isSharedTaskPeer } from "@cindy/device-link";
import { useEffect, useState } from "react";

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import type { FileBrowserListAllFilesResult, MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from "@/device-link/selfHostedRelayRouting";
import { decodeGzipBase64Text } from "@/session/fileBrowserActions";
import type { FileBrowserRemoteOpEntry } from "@/session/fileBrowserGrid";
import { coldStartRelayKey } from "@/session/mobileColdStartCache";

const LISTING_PREFIX = "xdt.fileBrowserListing.v2";
const LISTING_MAX_PERSISTED = 150;

const SNIPPET_PREFIX = "xdt.fileBrowserSnippet.v2";
const SNIPPET_MAX_PERSISTED = 240;
export const DOC_SNIPPET_MAX_FILE_BYTES = 96 * 1024;
const DOC_SNIPPET_MAX_CHARS = 2000;
const DOC_SNIPPET_CONCURRENCY = 3;

const listingWriter = createCacheWriter(LISTING_PREFIX, LISTING_MAX_PERSISTED);
const snippetWriter = createCacheWriter(SNIPPET_PREFIX, SNIPPET_MAX_PERSISTED);
const persistListing = listingWriter.write;
const persistSnippet = snippetWriter.write;

const PREVIEW_TEXT_MAX_ENTRIES = 15;
const LISTING_MEMORY_MAX_ENTRIES = 150;
const SNIPPET_MEMORY_MAX_ENTRIES = 240;
const EXPORT_URL_MAX_ENTRIES = 128;
const ALL_FILES_MAX_ENTRIES = 32;

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

let cacheClearEpoch = 0;

function scopedWorkdirKey(scope: string, workdir: string): string {
  const owner = getMobileAuthOwner();
  const relay = getActiveSelfHostedRelay();
  if (!owner.accountKey && !relay) {
    return JSON.stringify([scope, workdir]);
  }
  return JSON.stringify([owner.accountKey, coldStartRelayKey(relay), scope, workdir]);
}

function captureCacheScope() {
  return {
    owner: getMobileAuthOwner(),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
    clearEpoch: cacheClearEpoch,
  };
}

function isCacheScopeCurrent(captured: ReturnType<typeof captureCacheScope>): boolean {
  return (
    captured.clearEpoch === cacheClearEpoch
    && isMobileAuthOwnerCurrent(captured.owner)
    && getSelfHostedRelayRouteGeneration() === captured.relayGeneration
  );
}

const listingMemory = new Map<string, FileBrowserRemoteOpEntry[]>();

function listingKey(workdir: string, relPath: string): string {
  return `${workdir}\u0000${relPath}`;
}

function listingStorageKey(workdir: string, relPath: string): string {
  return `${LISTING_PREFIX}.${encodeURIComponent(workdir)}.${encodeURIComponent(relPath)}`;
}

export function getCachedListingSync(
  scope: string,
  workdir: string,
  relPath: string,
): FileBrowserRemoteOpEntry[] | null {
  if (getMobileAuthOwner().switching) return null;
  const scoped = scopedWorkdirKey(scope, workdir);
  return listingMemory.get(listingKey(scoped, relPath)) ?? null;
}

export async function readCachedListing(
  scope: string,
  workdir: string,
  relPath: string,
): Promise<FileBrowserRemoteOpEntry[] | null> {
  const captured = captureCacheScope();
  if (captured.owner.switching) return null;
  const scoped = scopedWorkdirKey(scope, workdir);
  const memory = listingMemory.get(listingKey(scoped, relPath));
  if (memory) return memory;
  const raw = await AsyncStorage.getItem(
    listingStorageKey(scoped, relPath),
  ).catch(() => null);
  if (!raw || !isCacheScopeCurrent(captured)) return null;
  try {
    const parsed = JSON.parse(raw) as { entries?: FileBrowserRemoteOpEntry[] };
    if (!Array.isArray(parsed.entries)) return null;
    setBoundedLru(listingMemory, listingKey(scoped, relPath), parsed.entries, LISTING_MEMORY_MAX_ENTRIES);
    return parsed.entries;
  } catch {
    return null;
  }
}

function sameFileListing(
  a: readonly FileBrowserRemoteOpEntry[] | undefined,
  b: readonly FileBrowserRemoteOpEntry[],
): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((entry, index) => {
    const next = b[index];
    return entry.name === next.name
      && entry.relPath === next.relPath
      && entry.type === next.type
      && entry.size === next.size
      && entry.mtimeMs === next.mtimeMs;
  });
}

export function storeCachedListing(
  scope: string,
  workdir: string,
  relPath: string,
  entries: FileBrowserRemoteOpEntry[],
): void {
  if (getMobileAuthOwner().switching) return;
  const scoped = scopedWorkdirKey(scope, workdir);
  const key = listingKey(scoped, relPath);
  const previous = listingMemory.get(key);
  const stored = entries.map((entry) => ({ ...entry }));
  setBoundedLru(listingMemory, key, stored, LISTING_MEMORY_MAX_ENTRIES);
  if (!sameFileListing(previous, stored)) {
    allFilesMemory.delete(scoped);
    const scan = allFilesInflight.get(scoped);
    if (scan) scan.invalidated = true;
  }
  const storageKey = listingStorageKey(scoped, relPath);
  persistListing(storageKey, JSON.stringify({ v: 1, at: Date.now(), entries: stored }));
}

const snippetMemory = new Map<string, string | null>();
const snippets = createFilePreviewQueue(DOC_SNIPPET_CONCURRENCY);

function snippetKey(workdir: string, relPath: string, mtimeMs: number): string {
  return `${workdir}\u0000${relPath}\u0000${mtimeMs}`;
}

function snippetStorageKey(
  workdir: string,
  relPath: string,
  mtimeMs: number,
): string {
  return `${SNIPPET_PREFIX}.${encodeURIComponent(workdir)}.${encodeURIComponent(relPath)}.${mtimeMs}`;
}

export function getCachedDocSnippetSync(
  scope: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
): string | null | undefined {
  if (getMobileAuthOwner().switching) return undefined;
  const scoped = scopedWorkdirKey(scope, workdir);
  return snippetMemory.get(snippetKey(scoped, relPath, mtimeMs));
}

export function loadDocSnippet(
  maker: Pick<MobileMakerTransport, "fileBrowser">,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  sizeBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const captured = captureCacheScope();
  if (captured.owner.switching) return Promise.resolve(null);
  const cacheWorkdir = scopedWorkdirKey(maker.fileBrowser.cacheScope, workdir);
  const key = snippetKey(cacheWorkdir, relPath, mtimeMs);
  const cached = snippetMemory.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const storageKey = snippetStorageKey(cacheWorkdir, relPath, mtimeMs);
  const lookup = async () => {
    if (sizeBytes > DOC_SNIPPET_MAX_FILE_BYTES) {
      if (isCacheScopeCurrent(captured)) setBoundedLru(snippetMemory, key, null, SNIPPET_MEMORY_MAX_ENTRIES);
      return null;
    }
    const persisted = await AsyncStorage.getItem(storageKey).catch(() => null);
    if (!isCacheScopeCurrent(captured)) return null;
    if (persisted === null) return undefined;
    setBoundedLru(snippetMemory, key, persisted, SNIPPET_MEMORY_MAX_ENTRIES);
    return persisted;
  };
  return snippets.load(key, signal, async () => {
    if (!isCacheScopeCurrent(captured)) return null;
    const res = await maker.fileBrowser.readFile(workdir, relPath, { acceptGzip: true });
    if (!isCacheScopeCurrent(captured)) return null;
    if (!res.ok) {
      if (res.code === "BINARY_FILE" || res.code === "OVERSIZE") {
        setBoundedLru(snippetMemory, key, null, SNIPPET_MEMORY_MAX_ENTRIES);
      }
      return null;
    }
    const content = res.data.contentEncoding === "gzip"
      ? decodeGzipBase64Text(res.data.content)
      : res.data.content;
    const snippet = content.slice(0, DOC_SNIPPET_MAX_CHARS);
    setBoundedLru(snippetMemory, key, snippet, SNIPPET_MEMORY_MAX_ENTRIES);
    persistSnippet(storageKey, snippet);
    return snippet;
  }, lookup);
}

export function useDocSnippet(
  maker: Pick<MobileMakerTransport, "fileBrowser">,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  sizeBytes: number,
  enabled: boolean,
): string | null {
  const key = snippetKey(
    scopedWorkdirKey(maker.fileBrowser.cacheScope, workdir),
    relPath,
    mtimeMs,
  );
  const [result, setResult] = useState(() => ({ key, snippet: enabled ? snippetMemory.get(key) ?? null : null }));

  useEffect(() => {
    if (!enabled || !workdir || !relPath) return undefined;
    const controller = new AbortController();
    const cached = snippetMemory.get(key);
    if (cached !== undefined) {
      setResult({ key, snippet: cached });
      return undefined;
    }
    const timer = setTimeout(() => {
      void loadDocSnippet(maker, workdir, relPath, mtimeMs, sizeBytes, controller.signal).then(
        (value) => {
          if (!controller.signal.aborted) setResult({ key, snippet: value });
        },
      );
    }, 200);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, key, maker, mtimeMs, relPath, sizeBytes, workdir]);

  return result.key === key ? result.snippet : null;
}

export interface CachedPreviewText {
  lines: string[];
  totalLines: number;
  truncated: boolean;
  content?: string;
}

const previewTextMemory = new Map<string, { mtimeMs: number; sizeBytes?: number; value: CachedPreviewText }>();

export function getCachedPreviewText(
  scope: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  deviceId: string,
  sizeBytes?: number,
): CachedPreviewText | null {
  if (isSharedTaskPeer(deviceId) || getMobileAuthOwner().switching) return null;
  const scoped = scopedWorkdirKey(scope, workdir);
  const key = snippetKey(scoped, relPath, 0);
  const value = previewTextMemory.get(key);
  if (!value || value.mtimeMs !== mtimeMs || value.sizeBytes !== sizeBytes) return null;
  previewTextMemory.delete(key);
  previewTextMemory.set(key, value);
  return value.value;
}

export function storeCachedPreviewText(
  scope: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  value: CachedPreviewText | null,
  deviceId: string,
  sizeBytes?: number,
): void {
  if (isSharedTaskPeer(deviceId) || getMobileAuthOwner().switching) return;
  const scoped = scopedWorkdirKey(scope, workdir);
  const key = snippetKey(scoped, relPath, 0);
  previewTextMemory.delete(key);
  if (value === null) return;
  previewTextMemory.set(key, { mtimeMs, sizeBytes, value });
  while (previewTextMemory.size > PREVIEW_TEXT_MAX_ENTRIES) {
    const oldest = previewTextMemory.keys().next().value;
    if (oldest === undefined) break;
    previewTextMemory.delete(oldest);
  }
}

export interface CachedExportUrlEntry {
  url: string;
  mimeType?: string;
  expiresAt?: string;
}

export interface CachedExportUpload {
  ossKey: string;
  mimeType: string;
  size: number;
}

const exportUrlMemory = new Map<string, { url: string; mimeType?: string; expiresAt?: string; expiresAtMs: number }>();
const EXPORT_URL_EXPIRY_MARGIN_MS = 60_000;
const exportUploadMemory = new Map<string, CachedExportUpload & { cachedAtMs: number }>();
const EXPORT_UPLOAD_TTL_MS = 10 * 60 * 1000;
const EXPORT_UPLOAD_MAX_ENTRIES = 64;

function exportUrlKey(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): string {
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const scopePrefix = `${owner.accountKey}\u0000${owner.generation}\u0000${relayKey}\u0000${relayGeneration}\u0000`;
  return videoCompat
    ? `${scopePrefix}${deviceId} ${workdir} ${relPath} ${mtimeMs} ${videoCompat}`
    : `${scopePrefix}${deviceId} ${workdir} ${relPath} ${mtimeMs}`;
}

export function getCachedExportEntry(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): CachedExportUrlEntry | null {
  if (getMobileAuthOwner().switching) return null;
  const key = exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat);
  const cached = exportUrlMemory.get(key);
  if (!cached) return null;
  if (Date.now() > cached.expiresAtMs - EXPORT_URL_EXPIRY_MARGIN_MS) {
    exportUrlMemory.delete(key);
    return null;
  }
  return {
    url: cached.url,
    ...(cached.mimeType ? { mimeType: cached.mimeType } : {}),
    ...(cached.expiresAt ? { expiresAt: cached.expiresAt } : {}),
  };
}

export function getCachedExportUrl(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): string | null {
  return getCachedExportEntry(deviceId, workdir, relPath, mtimeMs, videoCompat)?.url ?? null;
}

export function storeCachedExportUrl(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  url: string,
  expiresAt: string | undefined,
  videoCompat = "",
  mimeType?: string,
): void {
  if (getMobileAuthOwner().switching) return;
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(expiresAtMs)) return;
  setBoundedLru(exportUrlMemory, exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat), {
    url,
    ...(mimeType ? { mimeType } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    expiresAtMs,
  }, EXPORT_URL_MAX_ENTRIES);
}

export function getCachedExportUpload(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): CachedExportUpload | null {
  if (getMobileAuthOwner().switching) return null;
  const key = exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat);
  const cached = exportUploadMemory.get(key);
  if (!cached) return null;
  if (Date.now() - cached.cachedAtMs >= EXPORT_UPLOAD_TTL_MS) {
    exportUploadMemory.delete(key);
    return null;
  }
  return { ossKey: cached.ossKey, mimeType: cached.mimeType, size: cached.size };
}

export function storeCachedExportUpload(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  upload: CachedExportUpload,
  videoCompat = "",
): void {
  if (getMobileAuthOwner().switching) return;
  const key = exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat);
  exportUploadMemory.delete(key);
  exportUploadMemory.set(key, { ...upload, cachedAtMs: Date.now() });
  while (exportUploadMemory.size > EXPORT_UPLOAD_MAX_ENTRIES) {
    const oldest = exportUploadMemory.keys().next().value;
    if (oldest === undefined) break;
    exportUploadMemory.delete(oldest);
  }
}

export function clearCachedExportUrl(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): void {
  exportUrlMemory.delete(exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat));
}

export function clearCachedExportUpload(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): void {
  exportUploadMemory.delete(exportUrlKey(deviceId, workdir, relPath, mtimeMs, videoCompat));
}

type FileNameIndex = Pick<FileBrowserListAllFilesResult, "files" | "truncated">;
const allFilesMemory = new Map<string, {
  cap: number;
  result: FileNameIndex;
  expiresAt: number;
}>();
const allFilesInflight = new Map<string, {
  cap: number;
  result: Promise<FileNameIndex>;
  invalidated: boolean;
}>();
const ALL_FILES_TTL_MS = 60_000;

export function loadAllFilesIndex(
  maker: Pick<MobileMakerTransport, "fileBrowser">,
  workdir: string,
  cap: number,
): Promise<FileNameIndex> {
  const captured = captureCacheScope();
  if (captured.owner.switching) {
    return Promise.resolve({ files: [], truncated: false });
  }
  const key = scopedWorkdirKey(maker.fileBrowser.cacheScope, workdir);
  const cached = allFilesMemory.get(key);
  if (cached?.cap === cap && Date.now() < cached.expiresAt) return Promise.resolve(cached.result);
  const pending = allFilesInflight.get(key);
  if (pending) {
    if (!pending.invalidated && pending.cap === cap) return pending.result;
    const reload = () => loadAllFilesIndex(maker, workdir, cap);
    return pending.result.then(reload, reload);
  }
  const scan = {
    cap,
    invalidated: false,
    result: maker.fileBrowser.listAllFiles(workdir, cap).then(({ files, truncated, error }) => {
      if (error) throw new Error(error);
      const result = { files: files ?? [], truncated: truncated === true };
      if (!scan.invalidated && isCacheScopeCurrent(captured)) {
        setBoundedLru(allFilesMemory, key, { cap, result, expiresAt: Date.now() + ALL_FILES_TTL_MS }, ALL_FILES_MAX_ENTRIES);
      }
      return result;
    }).finally(() => {
      if (allFilesInflight.get(key) === scan) {
        allFilesInflight.delete(key);
      }
    }),
  };
  allFilesInflight.set(key, scan);
  return scan.result;
}

function clearFileBrowserMemory(): void {
  cacheClearEpoch += 1;
  listingWriter.cancelPending();
  snippetWriter.cancelPending();
  listingMemory.clear();
  snippetMemory.clear();
  previewTextMemory.clear();
  exportUrlMemory.clear();
  exportUploadMemory.clear();
  allFilesMemory.clear();
  for (const scan of allFilesInflight.values()) {
    scan.invalidated = true;
  }
  allFilesInflight.clear();
}

subscribeMobileAuthOwner(() => {
  clearFileBrowserMemory();
});

subscribeSelfHostedRelayRoute(() => {
  clearFileBrowserMemory();
});

async function collectPersistedKeys(prefix: string): Promise<string[]> {
  const indexKey = `${prefix}.index`;
  const collected = new Set<string>([indexKey]);
  const raw = await AsyncStorage.getItem(indexKey).catch(() => null);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const key of parsed) {
          if (typeof key === "string" && key.startsWith(`${prefix}.`)) {
            collected.add(key);
          }
        }
      }
    } catch {
    }
  }
  return [...collected];
}

export async function clearFileBrowserCache(): Promise<void> {
  clearFileBrowserMemory();
  await Promise.all([listingWriter.waitIdle(), snippetWriter.waitIdle()]);
  const targets = new Set<string>();
  if (typeof AsyncStorage.getAllKeys === "function") {
    const allKeys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
    for (const key of allKeys) {
      if (key.startsWith(LISTING_PREFIX) || key.startsWith(SNIPPET_PREFIX)) {
        targets.add(key);
      }
    }
  } else {
    const [listingKeys, snippetKeys] = await Promise.all([
      collectPersistedKeys(LISTING_PREFIX),
      collectPersistedKeys(SNIPPET_PREFIX),
    ]);
    for (const key of listingKeys) targets.add(key);
    for (const key of snippetKeys) targets.add(key);
  }
  const keysToRemove = [...targets];
  if (keysToRemove.length === 0) return;
  if (typeof AsyncStorage.multiRemove === "function") {
    await AsyncStorage.multiRemove(keysToRemove).catch(() => undefined);
  } else if (typeof AsyncStorage.removeItem === "function") {
    await Promise.all(keysToRemove.map((key) => AsyncStorage.removeItem(key).catch(() => undefined)));
  }
}

function createCacheWriter(prefix: string, cap: number) {
  const indexKey = `${prefix}.index`;
  let pending = new Map<string, string>();
  let draining = false;
  let drainPromise: Promise<void> = Promise.resolve();
  let writerEpoch = 0;

  async function persist(batch: Map<string, string>, expectedEpoch: number) {
    if (expectedEpoch !== writerEpoch) return;
    const written = await Promise.all(
      Array.from(batch, async ([key, value]) => {
        try {
          if (expectedEpoch !== writerEpoch) return null;
          await AsyncStorage.setItem(key, value);
          return key;
        } catch {
          return null;
        }
      }),
    );
    if (expectedEpoch !== writerEpoch) return;
    const keys = written.filter((key): key is string => key !== null);
    if (!keys.length) return;

    const raw = await AsyncStorage.getItem(indexKey);
    if (expectedEpoch !== writerEpoch) return;
    const index = new Set<string>();
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const key of parsed) {
            if (typeof key === "string" && key.startsWith(`${prefix}.`) && key !== indexKey) {
              index.add(key);
            }
          }
        }
      } catch {
      }
    }
    for (const key of keys) {
      index.delete(key);
      index.add(key);
    }
    const ordered = [...index];
    const evicted = ordered.splice(0, Math.max(0, ordered.length - cap));
    if (expectedEpoch !== writerEpoch) return;
    await AsyncStorage.setItem(indexKey, JSON.stringify(ordered));
    if (evicted.length && expectedEpoch === writerEpoch) {
      await AsyncStorage.multiRemove(evicted);
    }
  }

  async function drain() {
    await Promise.resolve();
    while (pending.size) {
      const batch = pending;
      const expectedEpoch = writerEpoch;
      pending = new Map();
      await persist(batch, expectedEpoch).catch(() => undefined);
    }
    draining = false;
  }

  return {
    write(key: string, value: string) {
      pending.delete(key);
      pending.set(key, value);
      if (draining) return;
      draining = true;
      drainPromise = drain();
    },
    cancelPending() {
      writerEpoch += 1;
      pending.clear();
    },
    async waitIdle() {
      await drainPromise.catch(() => undefined);
    },
  };
}

export const __testing = {
  listingMemory,
  snippetMemory,
  previewTextMemory,
  exportUrlMemory,
  exportUploadMemory,
  allFilesMemory,
  allFilesInflight,
  exportUrlKey,
};
