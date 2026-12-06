/**
 * projectIconDiskCache.ts — Mobile persistent local disk cache for project icons.
 *
 * - Manual uploaded project images (`cindy-media://blobs/<sha256>.png`) are content-addressed
 *   and immutable: once saved as local PNG files (`file://`), they survive restarts and offline
 *   sessions with zero TTL expiry and zero network traffic until the project's icon hash changes.
 * - Automatic discovered project icons (`sidebar-settings:get-project-auto-icon`) persist both
 *   the PNG file and metadata (`source`, `kind`, `candidate`, `checkedAt`). Resolved images stay
 *   fresh for 24 hours (matching Host/Desktop) and revalidate via stale-while-revalidate while
 *   keeping the cached image visible if the computer is offline.
 *
 * Pure logic with injected `ProjectIconDiskCacheIO` so node/vitest unit tests can exercise all
 * persistence, LRU, restart, SWR, and device-eviction invariants deterministically.
 */
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { decodeBase64Url } from '@cindy/device-link';
import { isStrictBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import {
  PROJECT_ICON_UPLOAD_LIMIT,
  type AutomaticProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';

export const MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS = 24 * 60 * 60_000;
export const MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS = 60_000;
export const MOBILE_PROJECT_ICON_MAX_BYTES = 16 * 1024 * 1024;
export const MOBILE_PROJECT_ICON_MAX_ENTRIES = 512;

const INDEX_VERSION = 1;
const SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_AUTO_KINDS = new Set<AutomaticProjectIcon['kind']>(['local', 'website', 'github', 'none']);

export interface ProjectIconDiskCacheIO {
  ensureDir(): void | Promise<void>;
  readIndexText(): Promise<string | null>;
  writeIndexText(text: string): void | Promise<void>;
  fileExists(name: string): boolean | Promise<boolean>;
  fileUri(name: string): string;
  deleteFile(name: string): void | Promise<void>;
  writeFileBase64(name: string, base64: string): number | null | Promise<number | null>;
  listFiles(): string[] | Promise<string[]>;
}

export interface ProjectIconDiskCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  now?: () => number;
}

interface ManualIndexEntry {
  kind: 'manual';
  deviceId: string;
  fileName: string;
  size: number;
  lastUsedAt: number;
}

interface AutoIndexEntry {
  kind: 'auto';
  deviceId: string;
  fileName: string | null;
  source: string;
  iconKind: AutomaticProjectIcon['kind'];
  candidate: boolean;
  checkedAt: number;
  size: number;
  lastUsedAt: number;
}

type IndexEntry = ManualIndexEntry | AutoIndexEntry;

interface IndexShape {
  version: number;
  entries: Record<string, IndexEntry>;
}

export interface AutoIconDiskHit {
  result: AutomaticProjectIcon;
  fresh: boolean;
  expiresAt: number;
}

export interface ProjectIconDiskCache {
  lookupManual(deviceId: string, blobSha256: string): Promise<string | null>;
  storeManual(deviceId: string, blobSha256: string, dataUrl: string): Promise<string | null>;
  lookupAuto(deviceId: string, projectKey: string): Promise<AutoIconDiskHit | null>;
  storeAuto(deviceId: string, projectKey: string, icon: AutomaticProjectIcon): Promise<AutomaticProjectIcon>;
  clearDevice(deviceId: string): Promise<void>;
  clearAll(): Promise<void>;
}

function hashHex(value: string): string {
  return bytesToHex(sha256(utf8ToBytes(value)));
}

function parseImageDraft(dataUrl: string): { ext: string; base64: string } | null {
  if (typeof dataUrl !== 'string' || dataUrl.length > PROJECT_ICON_UPLOAD_LIMIT) return null;
  const parsed = parseBase64DataUrl(dataUrl, /^data:image\/(png|jpeg|webp);base64$/);
  if (!parsed || !parsed.payload || !isStrictBase64Chars(parsed.payload)) return null;
  const subtype = parsed.header[1];
  const ext = subtype === 'jpeg' ? 'jpg' : subtype === 'webp' ? 'webp' : 'png';
  return { ext, base64: parsed.payload };
}

export function matchesManualProjectIconHash(dataUrl: string, blobSha256: string): boolean {
  const parsed = parseImageDraft(dataUrl);
  if (!parsed) return false;
  const bytes = decodeBase64Url(parsed.base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  return Boolean(bytes?.length && bytesToHex(sha256(bytes)) === blobSha256);
}

function parseIndex(text: string | null): Record<string, IndexEntry> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as Partial<IndexShape>;
    if (!parsed || parsed.version !== INDEX_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
      return {};
    }
    const clean: Record<string, IndexEntry> = {};
    for (const [key, raw] of Object.entries(parsed.entries)) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Partial<IndexEntry>;
      if (
        typeof entry.deviceId !== 'string' ||
        !entry.deviceId ||
        typeof entry.size !== 'number' ||
        !Number.isFinite(entry.size) ||
        entry.size < 0 ||
        typeof entry.lastUsedAt !== 'number' ||
        !Number.isFinite(entry.lastUsedAt)
      ) {
        continue;
      }
      if (entry.kind === 'manual') {
        if (typeof entry.fileName !== 'string' || !entry.fileName) continue;
        clean[key] = {
          kind: 'manual',
          deviceId: entry.deviceId,
          fileName: entry.fileName,
          size: entry.size,
          lastUsedAt: entry.lastUsedAt,
        };
      } else if (entry.kind === 'auto') {
        const auto = entry as Partial<AutoIndexEntry>;
        if (
          (auto.fileName !== null && (typeof auto.fileName !== 'string' || !auto.fileName)) ||
          typeof auto.source !== 'string' ||
          auto.source.length > 2048 ||
          !auto.iconKind ||
          !VALID_AUTO_KINDS.has(auto.iconKind) ||
          typeof auto.candidate !== 'boolean' ||
          typeof auto.checkedAt !== 'number' ||
          !Number.isFinite(auto.checkedAt)
        ) {
          continue;
        }
        clean[key] = {
          kind: 'auto',
          deviceId: auto.deviceId!,
          fileName: auto.fileName,
          source: auto.source,
          iconKind: auto.iconKind,
          candidate: auto.candidate,
          checkedAt: auto.checkedAt,
          size: auto.size!,
          lastUsedAt: auto.lastUsedAt!,
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function createProjectIconDiskCache(
  io: ProjectIconDiskCacheIO,
  options: ProjectIconDiskCacheOptions = {},
): ProjectIconDiskCache {
  const maxBytes = options.maxBytes ?? MOBILE_PROJECT_ICON_MAX_BYTES;
  const maxEntries = options.maxEntries ?? MOBILE_PROJECT_ICON_MAX_ENTRIES;
  const now = options.now ?? (() => Date.now());

  let entries: Map<string, IndexEntry> | null = null;
  let initPromise: Promise<void> | null = null;
  let writeChain: Promise<unknown> = Promise.resolve();
  let clearEpoch = 0;

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = writeChain.then(task, task);
    writeChain = next.catch(() => undefined);
    return next;
  }

  async function init(): Promise<Map<string, IndexEntry>> {
    if (entries) return entries;
    initPromise ??= (async () => {
      await io.ensureDir();
      const text = await io.readIndexText().catch(() => null);
      const map = new Map(Object.entries(parseIndex(text)));
      const knownFiles = new Set<string>();
      for (const entry of map.values()) {
        if (entry.fileName) knownFiles.add(entry.fileName);
      }
      const existingFiles = await Promise.resolve(io.listFiles()).catch(() => [] as string[]);
      for (const name of existingFiles) {
        if (!knownFiles.has(name)) {
          await Promise.resolve(io.deleteFile(name)).catch(() => undefined);
        }
      }
      entries = map;
    })();
    try {
      await initPromise;
      return entries!;
    } catch (error) {
      entries = null;
      initPromise = null;
      throw error;
    }
  }

  async function persistIndex(map: Map<string, IndexEntry>): Promise<void> {
    const shape: IndexShape = {
      version: INDEX_VERSION,
      entries: Object.fromEntries(map),
    };
    await Promise.resolve(io.writeIndexText(JSON.stringify(shape))).catch(() => undefined);
  }

  async function evictIfNeeded(map: Map<string, IndexEntry>, protectedKey?: string): Promise<void> {
    let totalBytes = 0;
    for (const entry of map.values()) totalBytes += entry.size;
    if (totalBytes <= maxBytes && map.size <= maxEntries) return;
    const candidates = [...map.entries()]
      .filter(([key]) => key !== protectedKey)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [key, entry] of candidates) {
      if (totalBytes <= maxBytes && map.size <= maxEntries) break;
      map.delete(key);
      totalBytes -= entry.size;
      if (entry.fileName) {
        await Promise.resolve(io.deleteFile(entry.fileName)).catch(() => undefined);
      }
    }
  }

  return {
    async lookupManual(deviceId: string, blobSha256: string): Promise<string | null> {
      if (!deviceId || !SHA256_RE.test(blobSha256)) return null;
      const map = await init().catch(() => null);
      if (!map) return null;
      const key = `m:${deviceId}\n${blobSha256}`;
      const entry = map.get(key);
      if (!entry || entry.kind !== 'manual') return null;
      const exists = await Promise.resolve(io.fileExists(entry.fileName)).catch(() => false);
      if (!exists) {
        map.delete(key);
        await persistIndex(map);
        return null;
      }
      entry.lastUsedAt = now();
      return io.fileUri(entry.fileName);
    },

    async storeManual(deviceId: string, blobSha256: string, dataUrl: string): Promise<string | null> {
      if (!deviceId || !SHA256_RE.test(blobSha256)) return null;
      const parsed = parseImageDraft(dataUrl);
      if (!parsed || !matchesManualProjectIconHash(dataUrl, blobSha256)) return null;
      const startEpoch = clearEpoch;
      return serialize(async () => {
        if (clearEpoch !== startEpoch) return null;
        const map = await init().catch(() => null);
        if (!map || clearEpoch !== startEpoch) return null;
        const key = `m:${deviceId}\n${blobSha256}`;
        const prev = map.get(key);
        const fileName = `m-${hashHex(key).slice(0, 32)}.${parsed.ext}`;
        const writtenSize = await Promise.resolve(io.writeFileBase64(fileName, parsed.base64)).catch(() => null);
        if (clearEpoch !== startEpoch) {
          await Promise.resolve(io.deleteFile(fileName)).catch(() => undefined);
          return null;
        }
        if (writtenSize === null || writtenSize <= 0) return null;
        if (prev?.fileName && prev.fileName !== fileName) {
          await Promise.resolve(io.deleteFile(prev.fileName)).catch(() => undefined);
        }
        map.set(key, {
          kind: 'manual',
          deviceId,
          fileName,
          size: writtenSize,
          lastUsedAt: now(),
        });
        await evictIfNeeded(map, key);
        await persistIndex(map);
        return io.fileUri(fileName);
      });
    },

    async lookupAuto(deviceId: string, projectKey: string): Promise<AutoIconDiskHit | null> {
      if (!deviceId || !projectKey) return null;
      const map = await init().catch(() => null);
      if (!map) return null;
      const key = `a:${deviceId}\n${projectKey}`;
      const entry = map.get(key);
      if (!entry || entry.kind !== 'auto') return null;
      let image: string | null = null;
      if (entry.fileName) {
        const exists = await Promise.resolve(io.fileExists(entry.fileName)).catch(() => false);
        if (!exists) {
          map.delete(key);
          await persistIndex(map);
          return null;
        }
        image = io.fileUri(entry.fileName);
      }
      entry.lastUsedAt = now();
      const ttl = image ? MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS : MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS;
      return {
        result: {
          image,
          source: entry.source,
          kind: entry.iconKind,
          candidate: entry.candidate,
        },
        fresh: now() - entry.checkedAt < ttl,
        expiresAt: entry.checkedAt + ttl,
      };
    },

    async storeAuto(
      deviceId: string,
      projectKey: string,
      icon: AutomaticProjectIcon,
    ): Promise<AutomaticProjectIcon> {
      if (!deviceId || !projectKey) return icon;
      const startEpoch = clearEpoch;
      return serialize(async () => {
        if (clearEpoch !== startEpoch) return icon;
        const map = await init().catch(() => null);
        if (!map || clearEpoch !== startEpoch) return icon;
        const key = `a:${deviceId}\n${projectKey}`;
        const prev = map.get(key);
        let fileName: string | null = null;
        let writtenSize = 0;
        let finalImage: string | null = icon.image;
        if (icon.image) {
          const parsed = parseImageDraft(icon.image);
          if (parsed) {
            const candidateName = `a-${hashHex(key + '\n' + parsed.base64).slice(0, 32)}.${parsed.ext}`;
            const size = await Promise.resolve(io.writeFileBase64(candidateName, parsed.base64)).catch(() => null);
            if (clearEpoch !== startEpoch) {
              await Promise.resolve(io.deleteFile(candidateName)).catch(() => undefined);
              return icon;
            }
            if (size !== null && size > 0) {
              fileName = candidateName;
              writtenSize = size;
              finalImage = io.fileUri(candidateName);
            }
          }
        }
        if (icon.image && !fileName) return icon;
        if (prev?.fileName && prev.fileName !== fileName) {
          await Promise.resolve(io.deleteFile(prev.fileName)).catch(() => undefined);
        }
        const ts = now();
        map.set(key, {
          kind: 'auto',
          deviceId,
          fileName,
          source: icon.source,
          iconKind: icon.kind,
          candidate: icon.candidate,
          checkedAt: ts,
          size: writtenSize,
          lastUsedAt: ts,
        });
        await evictIfNeeded(map, key);
        await persistIndex(map);
        return {
          image: finalImage,
          source: icon.source,
          kind: icon.kind,
          candidate: icon.candidate,
        };
      });
    },

    async clearDevice(deviceId: string): Promise<void> {
      if (!deviceId) return;
      await serialize(async () => {
        const map = await init().catch(() => null);
        if (!map) return;
        let changed = false;
        for (const [key, entry] of [...map.entries()]) {
          if (entry.deviceId !== deviceId) continue;
          changed = true;
          map.delete(key);
          if (entry.fileName) {
            await Promise.resolve(io.deleteFile(entry.fileName)).catch(() => undefined);
          }
        }
        if (changed) await persistIndex(map);
      });
    },

    async clearAll(): Promise<void> {
      clearEpoch += 1;
      await serialize(async () => {
        const map = await init().catch(() => null);
        if (map) {
          for (const entry of map.values()) {
            if (entry.fileName) {
              await Promise.resolve(io.deleteFile(entry.fileName)).catch(() => undefined);
            }
          }
          map.clear();
          await persistIndex(map);
        }
      });
    },
  };
}
