import AsyncStorage from "@react-native-async-storage/async-storage";
import { isSharedTaskPeer } from "@cindy/device-link";
import { useEffect, useState } from "react";

import type { FileBrowserListAllFilesResult, MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import { decodeGzipBase64Text } from "@/session/fileBrowserActions";
import type { FileBrowserRemoteOpEntry } from "@/session/fileBrowserGrid";

const LISTING_PREFIX = "xdt.fileBrowserListing.v2";
const LISTING_MAX_PERSISTED = 150;

const SNIPPET_PREFIX = "xdt.fileBrowserSnippet.v2";
const SNIPPET_MAX_PERSISTED = 240;
export const DOC_SNIPPET_MAX_FILE_BYTES = 96 * 1024;
const DOC_SNIPPET_MAX_CHARS = 2000;
const DOC_SNIPPET_CONCURRENCY = 3;

const persistListing = createCacheWriter(LISTING_PREFIX, LISTING_MAX_PERSISTED);
const persistSnippet = createCacheWriter(SNIPPET_PREFIX, SNIPPET_MAX_PERSISTED);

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
  workdir = JSON.stringify([scope, workdir]);
  return listingMemory.get(listingKey(workdir, relPath)) ?? null;
}

export async function readCachedListing(
  scope: string,
  workdir: string,
  relPath: string,
): Promise<FileBrowserRemoteOpEntry[] | null> {
  workdir = JSON.stringify([scope, workdir]);
  const memory = listingMemory.get(listingKey(workdir, relPath));
  if (memory) return memory;
  const raw = await AsyncStorage.getItem(
    listingStorageKey(workdir, relPath),
  ).catch(() => null);
  const refreshed = listingMemory.get(listingKey(workdir, relPath));
  if (refreshed) return refreshed;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { entries?: FileBrowserRemoteOpEntry[] };
    if (!Array.isArray(parsed.entries)) return null;
    setBoundedLru(listingMemory, listingKey(workdir, relPath), parsed.entries, LISTING_MEMORY_MAX_ENTRIES);
    return parsed.entries;
  } catch {
    return null;
  }
}

export function storeCachedListing(
  scope: string,
  workdir: string,
  relPath: string,
  entries: FileBrowserRemoteOpEntry[],
): void {
  workdir = JSON.stringify([scope, workdir]);
  setBoundedLru(listingMemory, listingKey(workdir, relPath), entries, LISTING_MEMORY_MAX_ENTRIES);
  allFilesMemory.delete(workdir);
  const scan = allFilesInflight.get(workdir);
  if (scan) scan.invalidated = true;
  const key = listingStorageKey(workdir, relPath);
  persistListing(key, JSON.stringify({ v: 1, at: Date.now(), entries }));
}

const snippetMemory = new Map<string, string | null>();
const snippetInflight = new Map<string, Promise<string | null>>();
let snippetActive = 0;
const snippetQueue: Array<() => void> = [];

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
  workdir = JSON.stringify([scope, workdir]);
  return snippetMemory.get(snippetKey(workdir, relPath, mtimeMs));
}

function withSnippetSlot<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      snippetActive += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          snippetActive -= 1;
          snippetQueue.shift()?.();
        });
    };
    if (snippetActive < DOC_SNIPPET_CONCURRENCY) run();
    else snippetQueue.push(run);
  });
}

export function loadDocSnippet(
  maker: Pick<MobileMakerTransport, "fileBrowser">,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  sizeBytes: number,
): Promise<string | null> {
  const cacheWorkdir = JSON.stringify([maker.fileBrowser.cacheScope, workdir]);
  const key = snippetKey(cacheWorkdir, relPath, mtimeMs);
  const cached = snippetMemory.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = snippetInflight.get(key);
  if (pending) return pending;

  const task = (async (): Promise<string | null> => {
    if (sizeBytes > DOC_SNIPPET_MAX_FILE_BYTES) {
      setBoundedLru(snippetMemory, key, null, SNIPPET_MEMORY_MAX_ENTRIES);
      return null;
    }
    const storageKey = snippetStorageKey(cacheWorkdir, relPath, mtimeMs);
    const persisted = await AsyncStorage.getItem(storageKey).catch(() => null);
    if (persisted !== null) {
      setBoundedLru(snippetMemory, key, persisted, SNIPPET_MEMORY_MAX_ENTRIES);
      return persisted;
    }
    const snippet = await withSnippetSlot(async () => {
      const res = await maker.fileBrowser.readFile(workdir, relPath, {
        acceptGzip: true,
      });
      if (!res.ok) return null;
      const content =
        res.data.contentEncoding === "gzip"
          ? decodeGzipBase64Text(res.data.content)
          : res.data.content;
      return content.slice(0, DOC_SNIPPET_MAX_CHARS);
    });
    setBoundedLru(snippetMemory, key, snippet, SNIPPET_MEMORY_MAX_ENTRIES);
    if (snippet !== null) persistSnippet(storageKey, snippet);
    return snippet;
  })()
    .catch(() => null)
    .finally(() => {
      snippetInflight.delete(key);
    });
  snippetInflight.set(key, task);
  return task;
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
    JSON.stringify([maker.fileBrowser.cacheScope, workdir]),
    relPath,
    mtimeMs,
  );
  const [snippet, setSnippet] = useState<string | null>(() =>
    enabled ? (snippetMemory.get(key) ?? null) : null,
  );

  useEffect(() => {
    if (!enabled || !workdir || !relPath) return undefined;
    let cancelled = false;
    const cached = snippetMemory.get(key);
    if (cached !== undefined) {
      setSnippet(cached);
      return undefined;
    }
    const timer = setTimeout(() => {
      void loadDocSnippet(maker, workdir, relPath, mtimeMs, sizeBytes).then(
        (value) => {
          if (!cancelled) setSnippet(value);
        },
      );
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, key, maker, mtimeMs, relPath, sizeBytes, workdir]);

  return snippet;
}

export interface CachedPreviewText {
  lines: string[];
  totalLines: number;
  truncated: boolean;
  content?: string;
}

const previewTextMemory = new Map<string, CachedPreviewText>();

export function getCachedPreviewText(
  scope: string,
  workdir: string,
  relPath: string,
  _mtimeMs: number,
  deviceId: string,
): CachedPreviewText | null {
  if (isSharedTaskPeer(deviceId)) return null;
  workdir = JSON.stringify([scope, workdir]);
  const key = snippetKey(workdir, relPath, 0);
  const value = previewTextMemory.get(key);
  if (!value) return null;
  previewTextMemory.delete(key);
  previewTextMemory.set(key, value);
  return value;
}

export function storeCachedPreviewText(
  scope: string,
  workdir: string,
  relPath: string,
  _mtimeMs: number,
  value: CachedPreviewText | null,
  deviceId: string,
): void {
  if (isSharedTaskPeer(deviceId)) return;
  workdir = JSON.stringify([scope, workdir]);
  const key = snippetKey(workdir, relPath, 0);
  previewTextMemory.delete(key);
  if (value === null) return;
  previewTextMemory.set(key, value);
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
  return videoCompat
    ? `${deviceId} ${workdir} ${relPath} ${mtimeMs} ${videoCompat}`
    : `${deviceId} ${workdir} ${relPath} ${mtimeMs}`;
}

export function getCachedExportEntry(
  deviceId: string,
  workdir: string,
  relPath: string,
  mtimeMs: number,
  videoCompat = "",
): CachedExportUrlEntry | null {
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
  const key = JSON.stringify([maker.fileBrowser.cacheScope, workdir]);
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
      if (!scan.invalidated) {
        setBoundedLru(allFilesMemory, key, { cap, result, expiresAt: Date.now() + ALL_FILES_TTL_MS }, ALL_FILES_MAX_ENTRIES);
      }
      return result;
    }).finally(() => {
      allFilesInflight.delete(key);
    }),
  };
  allFilesInflight.set(key, scan);
  return scan.result;
}

function createCacheWriter(prefix: string, cap: number) {
  const indexKey = `${prefix}.index`;
  let pending = new Map<string, string>();
  let draining = false;

  async function persist(batch: Map<string, string>) {
    const written = await Promise.all(
      Array.from(batch, async ([key, value]) => {
        try {
          await AsyncStorage.setItem(key, value);
          return key;
        } catch {
          return null;
        }
      }),
    );
    const keys = written.filter((key): key is string => key !== null);
    if (!keys.length) return;

    const raw = await AsyncStorage.getItem(indexKey);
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
    await AsyncStorage.setItem(indexKey, JSON.stringify(ordered));
    if (evicted.length) await AsyncStorage.multiRemove(evicted);
  }

  async function drain() {
    await Promise.resolve();
    while (pending.size) {
      const batch = pending;
      pending = new Map();
      await persist(batch).catch(() => undefined);
    }
    draining = false;
  }

  return (key: string, value: string) => {
    pending.delete(key);
    pending.set(key, value);
    if (draining) return;
    draining = true;
    void drain();
  };
}

export const __testing = {
  listingMemory,
  snippetMemory,
  previewTextMemory,
  exportUrlMemory,
  exportUploadMemory,
};
