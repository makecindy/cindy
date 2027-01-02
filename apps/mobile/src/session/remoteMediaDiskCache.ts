import { validFileVersion } from '@cindy/device-link';

export interface RemoteMediaDiskCacheIO {
  ensureDir(): void | Promise<void>;
  readIndexText(): Promise<string | null>;
  writeIndexText(text: string): void | Promise<void>;
  fileExists(name: string): boolean | Promise<boolean>;
  fileSize?(name: string): number | Promise<number>;
  fileUri(name: string): string;
  deleteFile(name: string): void | Promise<void>;
  download(url: string, name: string, expectedSize?: number): Promise<number | null>;
  writeFileBase64?(name: string, base64: string): number | null | Promise<number | null>;
  listFiles(): string[] | Promise<string[]>;
}

export interface RemoteMediaDiskCacheOptions {
  maxBytes?: number;
  availableBytes?(): number;
  reserveBytes?: number;
  persistAccess?: boolean;
  canEvict?(mimeType: string): boolean;
  now?(): number;
}

export type RemoteMediaVersionKind = 'file' | 'inline';

function validVersionKind(value: unknown): value is RemoteMediaVersionKind {
  return value === 'file' || value === 'inline';
}

export interface RemoteMediaDiskCacheHit {
  uri: string;
  mimeType: string;
  size: number;
  version?: string;
  sourceVersion?: string;
  versionKind?: RemoteMediaVersionKind;
}

type RetainCacheHit = (uri: string, protect: () => () => void) => void;

export interface RemoteMediaDiskCache {
  protect(sourceUrl: string, expectedUri?: string): () => void;
  lookup(sourceUrl: string, version?: string, retain?: RetainCacheHit): Promise<RemoteMediaDiskCacheHit | null>;
  canFit(requiredBytes?: number, protectedSourceUrl?: string): Promise<boolean>;
  prune(requiredBytes?: number, protectedSourceUrl?: string): Promise<boolean>;
  remove(sourceUrl: string, expected?: RemoteMediaDiskCacheHit): Promise<void>;
  store(
    sourceUrl: string,
    downloadUrl: string,
    mimeType: string,
    expectedSize?: number,
    version?: string,
    sourceVersion?: string,
    versionKind?: RemoteMediaVersionKind,
  ): Promise<boolean>;
  storeBytes(
    sourceUrl: string,
    base64: string,
    mimeType: string,
    version?: string,
    sourceVersion?: string,
    versionKind?: RemoteMediaVersionKind,
  ): Promise<boolean>;
}

const DEFAULT_MAX_BYTES = Infinity;
const INDEX_VERSION = 1;
const ACCESS_PERSIST_DELAY_MS = 1_000;
const protectedFiles = new Map<string, { count: number; onUnused: () => void }>();

export function retainProtectedRemoteMediaFile(uri: string): (() => void) | undefined {
  const file = protectedFiles.get(uri);
  if (!file) return undefined;
  file.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    file.count -= 1;
    if (file.count === 0) {
      protectedFiles.delete(uri);
      file.onUnused();
    }
  };
}

interface IndexEntry {
  name: string;
  mimeType: string;
  size: number;
  lastUsedAt: number;
  version?: string;
  sourceVersion?: string;
  versionKind?: RemoteMediaVersionKind;
}

interface IndexShape {
  version: number;
  entries: Record<string, IndexEntry>;
}

export function createRemoteMediaDiskCache(
  io: RemoteMediaDiskCacheIO,
  options: RemoteMediaDiskCacheOptions = {},
): RemoteMediaDiskCache {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const now = options.now ?? (() => Date.now());

  let entries: Map<string, IndexEntry> | null = null;
  let initPromise: Promise<void> | null = null;
  let accessWriteTimer: ReturnType<typeof setTimeout> | undefined;
  let indexWrites: Promise<unknown> = Promise.resolve();
  const downloading = new Map<string, { downloadUrl: string; task: Promise<boolean> }>();
  const retiredFiles = new Set<string>();

  function init(): Promise<void> {
    return initPromise ??= (async () => {
      await io.ensureDir();
      const text = await io.readIndexText();
      entries = new Map(Object.entries(parseIndex(text)));
      const known = new Set([...entries.values()].map((entry) => entry.name));
      const files = await Promise.resolve(io.listFiles()).catch(() => [] as string[]);
      for (const name of files) {
        if (known.has(name) || protectedFiles.has(io.fileUri(name))) continue;
        await Promise.resolve(io.deleteFile(name)).catch(() => undefined);
      }
    })().catch(error => {
      entries = null;
      initPromise = null;
      throw error;
    });
  }

  function tryInit(): Promise<boolean> {
    return init().then(() => true, () => false);
  }

  async function persistIndex(): Promise<void> {
    if (accessWriteTimer !== undefined) {
      clearTimeout(accessWriteTimer);
      accessWriteTimer = undefined;
    }
    if (!entries) return;
    const shape: IndexShape = { version: INDEX_VERSION, entries: Object.fromEntries(entries) };
    const text = JSON.stringify(shape);
    const write = indexWrites.then(() => io.writeIndexText(text));
    indexWrites = write.catch(() => undefined);
    await write;
  }

  function deferAccessWrite(): void {
    if (accessWriteTimer !== undefined) return;
    accessWriteTimer = setTimeout(() => {
      accessWriteTimer = undefined;
      void persistIndex().catch(() => undefined);
    }, ACCESS_PERSIST_DELAY_MS);
  }

  async function retire(name: string) {
    if (protectedFiles.has(io.fileUri(name))) retiredFiles.add(name);
    else await deleteCachedFile(name);
  }

  async function deleteCachedFile(name: string): Promise<void> {
    try { await io.deleteFile(name); } catch { }
  }

  function reclaimRetiredFile(key: string, name: string): void {
    if (!retiredFiles.has(name) || protectedFiles.has(io.fileUri(name))) return;
    const pending = downloading.get(key);
    if (pending) {
      const reclaim = () => reclaimRetiredFile(key, name);
      void pending.task.then(reclaim, reclaim);
      return;
    }
    retiredFiles.delete(name);
    void deleteCachedFile(name);
  }

  function protectEntry(key: string, name: string): () => void {
    const uri = io.fileUri(name);
    if (!protectedFiles.has(uri)) {
      protectedFiles.set(uri, { count: 0, onUnused: () => reclaimRetiredFile(key, name) });
    }
    return retainProtectedRemoteMediaFile(uri)!;
  }

  async function commitWrittenFile(
    key: string,
    name: string,
    prev: IndexEntry | undefined,
    size: number | null,
    mimeType: string,
    version?: string,
    expectedSize?: number,
    sourceVersion?: string,
    versionKind?: RemoteMediaVersionKind,
  ): Promise<boolean> {
    if (size === null) {
      if (prev?.name !== name && !retiredFiles.has(name)) {
        await deleteCachedFile(name);
      }
      return false;
    }
    if (size < 0 || (size === 0 && expectedSize !== 0) || !entries) {
      if (!retiredFiles.has(name)) await deleteCachedFile(name);
      if (prev && prev.name === name && entries) {
        entries.delete(key);
        await persistIndex().catch(() => undefined);
      }
      return false;
    }
    retiredFiles.delete(name);
    entries.set(key, {
      name,
      mimeType,
      size,
      lastUsedAt: now(),
      ...(version ? { version } : {}),
      ...(sourceVersion ? { sourceVersion } : {}),
      ...(versionKind ? { versionKind } : {}),
    });
    if (prev && prev.name !== name) await retire(prev.name);
    await evictOverBudget();
    await persistIndex().catch(() => undefined);
    return entries.get(key)?.name === name;
  }

  async function evictOverBudget(): Promise<void> {
    if (!entries || !Number.isFinite(maxBytes)) return;
    let total = 0;
    for (const entry of entries.values()) total += entry.size;
    if (total <= maxBytes) return;
    const byOldest = [...entries.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [key, entry] of byOldest) {
      if (total <= maxBytes) break;
      if (protectedFiles.has(io.fileUri(entry.name)) || options.canEvict?.(entry.mimeType) === false) continue;
      entries.delete(key);
      total -= entry.size;
      await Promise.resolve(io.deleteFile(entry.name)).catch(() => undefined);
    }
  }

  async function canFit(requiredBytes = 0, protectedSourceUrl?: string): Promise<boolean> {
    if (!await tryInit()) return false;
    if (!options.availableBytes) return true;
    const needed = requiredBytes + (options.reserveBytes ?? 0);
    const available = options.availableBytes();
    if (available >= needed) return true;
    const protectedKey = protectedSourceUrl === undefined ? undefined : cacheKeyOf(protectedSourceUrl);
    let evictable = 0;
    for (const [key, entry] of entries!) {
      if (key === protectedKey || downloading.has(key) || protectedFiles.has(io.fileUri(entry.name)) ||
        options.canEvict?.(entry.mimeType) === false) continue;
      evictable += entry.size;
      if (available + evictable >= needed) return true;
    }
    return false;
  }

  async function prune(requiredBytes = 0, protectedSourceUrl?: string): Promise<boolean> {
    if (!await tryInit()) return false;
    const protectedKey = protectedSourceUrl === undefined ? undefined : cacheKeyOf(protectedSourceUrl);
    const needed = requiredBytes + (options.reserveBytes ?? 0);
    const enough = () => !options.availableBytes || options.availableBytes() >= needed;
    if (enough()) return true;
    const oldest = [...entries!.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const evictable = oldest.filter(([key, entry]) =>
      key !== protectedKey && !downloading.has(key) && !protectedFiles.has(io.fileUri(entry.name)) &&
      options.canEvict?.(entry.mimeType) !== false);
    if (options.availableBytes) {
      const potential = options.availableBytes() + evictable.reduce((sum, [, entry]) => sum + entry.size, 0);
      if (potential < needed) return false;
    }
    for (const [key, entry] of evictable) {
      if (enough()) break;
      try {
        await io.deleteFile(entry.name);
        entries!.delete(key);
      } catch { }
    }
    await persistIndex().catch(() => undefined);
    return enough();
  }

  return {
    protect(sourceUrl, expectedUri) {
      const key = cacheKeyOf(sourceUrl);
      const entry = entries?.get(key);
      if (expectedUri && (!entry || io.fileUri(entry.name) !== expectedUri)) throw new Error('MEDIA_SOURCE_CHANGED');
      return entry ? protectEntry(key, entry.name) : () => undefined;
    },
    canFit,
    prune,
    async remove(sourceUrl, expected) {
      await init();
      const key = cacheKeyOf(sourceUrl);
      await downloading.get(key)?.task.catch(() => false);
      const entry = entries?.get(key);
      if (!entry) return;
      if (expected && (entry.version !== expected.version || entry.sourceVersion !== expected.sourceVersion
        || entry.versionKind !== expected.versionKind || io.fileUri(entry.name) !== expected.uri)) return;
      entries!.delete(key);
      await retire(entry.name);
      await persistIndex().catch(() => undefined);
    },
    async lookup(sourceUrl, version, retain) {
      if (version !== undefined && !validFileVersion(version)) return null;
      if (!await tryInit()) return null;
      const key = cacheKeyOf(sourceUrl);
      let entry = entries?.get(key);
      if (!entry || (version !== undefined && entry.version !== version)) return null;
      const { name } = entry;
      for (;;) {
        const exists = await Promise.resolve(io.fileExists(name)).catch(() => false);
        const sizeMatches = !io.fileSize || await Promise.resolve(io.fileSize(name)).catch(() => -1) === entry.size;
        const current = entries?.get(key);
        if (current !== entry) {
          if (!current || current.name !== name || current.version !== entry.version) return null;
          entry = current;
          continue;
        }
        if (exists && sizeMatches) break;
        entries?.delete(key);
        return null;
      }
      const uri = io.fileUri(name);
      retain?.(uri, () => protectEntry(key, name));
      entry.lastUsedAt = now();
      if (options.persistAccess) deferAccessWrite();
      return { uri, mimeType: entry.mimeType, size: entry.size,
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.sourceVersion ? { sourceVersion: entry.sourceVersion } : {}),
        ...(entry.versionKind ? { versionKind: entry.versionKind } : {}) };
    },

    async store(sourceUrl, downloadUrl, mimeType, expectedSize, version, sourceVersion, versionKind) {
      if ((version !== undefined && !validFileVersion(version))
        || (sourceVersion !== undefined && !validFileVersion(sourceVersion))
        || (versionKind !== undefined && !validVersionKind(versionKind))) return false;
      if (!await tryInit()) return false;
      if (expectedSize !== undefined && expectedSize > maxBytes) return false;
      if (options.availableBytes && !(await prune(expectedSize ?? 0, sourceUrl))) return false;
      const kind = version && !sourceVersion ? versionKind : undefined;
      const key = cacheKeyOf(sourceUrl);
      const run = async (): Promise<boolean> => {
        await io.ensureDir();
        const name = `${key}${version ? `-${version}` : ''}.${extOfMime(mimeType)}`;
        const prev = entries?.get(key);
        const size = await io.download(downloadUrl, name, expectedSize);
        return commitWrittenFile(key, name, prev, size, mimeType, version, expectedSize, sourceVersion, kind);
      };
      const dedupeKey = `${downloadUrl}\n${version ?? ''}\n${sourceVersion ?? ''}\n${kind ?? ''}`;
      const pending = downloading.get(key);
      if (pending && pending.downloadUrl === dedupeKey) return pending.task;
      const base: Promise<boolean> = pending
        ? pending.task.catch(() => undefined).then(run)
        : run();
      const entry = { downloadUrl: dedupeKey, task: base };
      entry.task = base.finally(() => {
        if (downloading.get(key) === entry) downloading.delete(key);
      });
      downloading.set(key, entry);
      return entry.task;
    },

    async storeBytes(sourceUrl, base64, mimeType, version, sourceVersion, versionKind) {
      if (!io.writeFileBase64 || !base64
        || (version !== undefined && !validFileVersion(version))
        || (sourceVersion !== undefined && !validFileVersion(sourceVersion))
        || (versionKind !== undefined && !validVersionKind(versionKind))) return false;
      if (!await tryInit()) return false;
      const kind = version && !sourceVersion ? versionKind : undefined;
      const key = cacheKeyOf(sourceUrl);
      const run = async (): Promise<boolean> => {
        await io.ensureDir();
        const name = `${key}${version ? `-${version}` : ''}.${extOfMime(mimeType)}`;
        const prev = entries?.get(key);
        const size = await Promise.resolve(io.writeFileBase64!(name, base64)).catch(() => null);
        return commitWrittenFile(key, name, prev, size, mimeType, version, undefined, sourceVersion, kind);
      };
      const pending = downloading.get(key);
      const base: Promise<boolean> = pending
        ? pending.task.catch(() => undefined).then(run)
        : run();
      const entry = { downloadUrl: 'inline:bytes', task: base };
      entry.task = base.finally(() => {
        if (downloading.get(key) === entry) downloading.delete(key);
      });
      downloading.set(key, entry);
      return entry.task;
    },
  };
}

function parseIndex(text: string | null): Record<string, IndexEntry> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as IndexShape;
    if (!parsed || parsed.version !== INDEX_VERSION || typeof parsed.entries !== 'object' || !parsed.entries) {
      return {};
    }
    const out: Record<string, IndexEntry> = {};
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (value
        && typeof value.name === 'string'
        && /^[a-f0-9]{18}(?:-[a-f0-9]{64})?\.[a-z0-9]+$/.test(value.name)
        && typeof value.mimeType === 'string'
        && Number.isSafeInteger(value.size) && value.size >= 0
        && Number.isFinite(value.lastUsedAt)
        && (value.version === undefined || validFileVersion(value.version))
        && (value.sourceVersion === undefined || validFileVersion(value.sourceVersion))
        && (value.versionKind === undefined || validVersionKind(value.versionKind))) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function cacheKeyOf(sourceUrl: string): string {
  const h1 = fnv1a(sourceUrl, 0x811c9dc5);
  const h2 = fnv1a(sourceUrl, h1 || 0x811c9dc5);
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${(sourceUrl.length % 0xff).toString(16).padStart(2, '0')}`;
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function imageMimeFromUrl(url: string): string | null {
  const match = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url);
  const ext = match?.[1]?.toLowerCase();
  if (!ext) return null;
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'bmp') return 'image/bmp';
  return null;
}

export function extOfMime(mimeType: string): string {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/svg+xml') return 'svg';
  if (mimeType === 'image/bmp') return 'bmp';
  if (mimeType === 'video/mp4') return 'mp4';
  if (mimeType === 'video/quicktime') return 'mov';
  if (mimeType === 'video/webm') return 'webm';
  if (mimeType === 'video/x-matroska') return 'mkv';
  return 'img';
}

export const __testing = { parseIndex, fnv1a };
