/**
 * Local persistent cache for project icons (both manually uploaded `cindy-media://blobs/<sha256>.png`
 * and automatically discovered project icons) across local and remote (`device-link`) computers.
 *
 * - Manual icons are content-addressed by SHA-256 and never expire by TTL: once copied into this
 *   computer's `cindy-media` integration cache, restarts and offline peers reuse the local blob URL
 *   with zero network traffic until `HostProjectAliasesSnapshot.icons[projectKey]` changes hash.
 * - Remote automatic icons persist metadata (`source`, `kind`, `candidate`, `checkedAt`, local
 *   `cindy-media://` URL) in an account-scoped file store, reusing the Host's 24h hit / 1h miss
 *   freshness window and stale-while-revalidate refresh (retaining the previous cached icon if
 *   the remote computer is offline or fails).
 */
import { createHash } from 'node:crypto';
import { parseBase64DataUrl } from '@cindy/maker-shared';
import {
  isProjectImage,
  isProjectImageDraft,
  parseAutomaticProjectIcon,
  PROJECT_ICON_UPLOAD_LIMIT,
  type AutomaticProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';

export const PROJECT_ICON_CACHE = 'project-icon';
export const PROJECT_AUTO_ICON_HIT_TTL_MS = 24 * 60 * 60_000;
export const PROJECT_AUTO_ICON_MISS_TTL_MS = 60 * 60_000;
export const PROJECT_ICON_FAILURE_BACKOFF_MS = 60_000;
export const PROJECT_AUTO_ICON_MAX_ENTRIES = 512;

export interface CachedRemoteAutoIconEntry {
  icon: string | null;
  source: string;
  kind: AutomaticProjectIcon['kind'];
  candidate: boolean;
  checkedAt: number;
}

export interface ProjectIconCacheScope {
  key: string;
  assertCurrent: () => void;
  getBlob: (cacheKey: string) => Promise<string | null>;
  putBlob: (cacheKey: string, bytes: Uint8Array, mimeType: string) => Promise<string>;
  readAutoEntry: (entryKey: string) => CachedRemoteAutoIconEntry | null;
  writeAutoEntry: (entryKey: string, entry: CachedRemoteAutoIconEntry) => Promise<void>;
}

export interface ProjectIconCacheDeps {
  localBlob: (url: string) => Promise<string | null>;
  scope: () => ProjectIconCacheScope;
  fetchRemoteImage: (deviceId: string, projectKey: string, assertCurrent: () => void) => Promise<unknown>;
  fetchRemoteAutoIcon: (deviceId: string, projectKey: string, assertCurrent: () => void) => Promise<unknown>;
  readLocalAutoEntry: (projectKey: string) => (Omit<CachedRemoteAutoIconEntry, 'checkedAt'> & { fresh: boolean }) | null;
  resolveLocalAutoIcon: (projectKey: string) => Promise<AutomaticProjectIcon>;
  clearRemoteAutoEntriesForDevice: (deviceId: string) => Promise<void>;
  clearAllRemoteAutoEntries: () => Promise<void>;
  sniff: (bytes: Uint8Array) => string | null;
  now?: () => number;
}

export interface CachedProjectImageRequest {
  deviceId?: string | null;
  projectKey: string;
  icon: string;
  fetch?: boolean;
}

export interface CachedProjectAutoIconRequest {
  deviceId?: string | null;
  projectKey: string;
  fetch?: boolean;
}

const BLOB_RE = /^cindy-media:\/\/blobs\/([0-9a-f]{64})\.png$/;

function decodeProjectImageDraft(value: unknown): Uint8Array | null {
  if (!isProjectImageDraft(value)) return null;
  const parsed = parseBase64DataUrl(value, /^data:image\/(png|jpeg|webp);base64$/);
  if (!parsed) return null;
  const bytes = Buffer.from(parsed.payload, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > PROJECT_ICON_UPLOAD_LIMIT) return null;
  return bytes;
}

export function remoteProjectAutoEntryKey(deviceId: string, projectKey: string): string {
  return `${deviceId}\n${projectKey}`;
}

export function remoteProjectImageCacheKey(deviceId: string, icon: string): string | null {
  const match = isProjectImage(icon) ? BLOB_RE.exec(icon) : null;
  return match ? `${PROJECT_ICON_CACHE}:blob:${deviceId}:${match[1]}` : null;
}

export function pruneRemoteAutoIconEntries(
  entries: Record<string, CachedRemoteAutoIconEntry>,
  maxEntries = PROJECT_AUTO_ICON_MAX_ENTRIES,
): Record<string, CachedRemoteAutoIconEntry> {
  const keys = Object.keys(entries);
  if (keys.length <= maxEntries) return entries;
  const kept = keys
    .sort((a, b) => (entries[b]?.checkedAt ?? 0) - (entries[a]?.checkedAt ?? 0))
    .slice(0, maxEntries);
  const next: Record<string, CachedRemoteAutoIconEntry> = {};
  for (const key of kept) {
    const entry = entries[key];
    if (entry) next[key] = entry;
  }
  return next;
}

export function createProjectIconCache(deps: ProjectIconCacheDeps) {
  const now = deps.now ?? Date.now;
  const imageInflight = new Map<string, Promise<string | null>>();
  const imageFailedUntil = new Map<string, number>();
  const autoInflight = new Map<string, Promise<AutomaticProjectIcon | null>>();
  const autoFailedUntil = new Map<string, number>();
  const deviceGenerations = new Map<string, number>();

  function clearMemoryForDevice(deviceId: string): void {
    deviceGenerations.set(deviceId, (deviceGenerations.get(deviceId) ?? 0) + 1);
    const token = `\n${deviceId}\n`;
    const blobToken = `:${deviceId}:`;
    for (const key of imageFailedUntil.keys()) {
      if (key.includes(blobToken)) imageFailedUntil.delete(key);
    }
    for (const key of imageInflight.keys()) {
      if (key.includes(blobToken)) imageInflight.delete(key);
    }
    for (const key of autoFailedUntil.keys()) {
      if (key.includes(token)) autoFailedUntil.delete(key);
    }
    for (const key of autoInflight.keys()) {
      if (key.includes(token)) autoInflight.delete(key);
    }
  }

  async function ingestDraft(
    scope: ProjectIconCacheScope,
    cacheKey: string,
    draft: unknown,
  ): Promise<string | null> {
    const bytes = decodeProjectImageDraft(draft);
    if (!bytes) return null;
    const mimeType = deps.sniff(bytes);
    if (!mimeType?.startsWith('image/')) return null;
    scope.assertCurrent();
    return scope.putBlob(cacheKey, bytes, mimeType);
  }

  async function resolveImage(request: CachedProjectImageRequest): Promise<string | null> {
    if (!isProjectImage(request.icon) || !request.projectKey) return null;
    const deviceId = request.deviceId?.trim() || null;
    if (!deviceId) {
      return deps.localBlob(request.icon).catch(() => null);
    }
    const cacheKey = remoteProjectImageCacheKey(deviceId, request.icon);
    if (!cacheKey) return null;
    const scope = deps.scope();
    const hit = await scope.getBlob(cacheKey).catch(() => null);
    if (hit) return hit;
    const local = await deps.localBlob(request.icon).catch(() => null);
    if (local) return local;
    if (!request.fetch) return null;

    const slot = `${scope.key}\n${cacheKey}`;
    if ((imageFailedUntil.get(slot) ?? 0) > now()) return null;
    const pending = imageInflight.get(slot);
    if (pending) return pending;

    const generation = deviceGenerations.get(deviceId) ?? 0;
    const run = (async (): Promise<string | null> => {
      const raw = await deps.fetchRemoteImage(deviceId, request.projectKey, scope.assertCurrent);
      if ((deviceGenerations.get(deviceId) ?? 0) !== generation) return null;
      const saved = await ingestDraft(scope, cacheKey, raw);
      if ((deviceGenerations.get(deviceId) ?? 0) !== generation) return null;
      return saved;
    })()
      .catch(() => null)
      .then((url) => {
        if (url) imageFailedUntil.delete(slot);
        else imageFailedUntil.set(slot, now() + PROJECT_ICON_FAILURE_BACKOFF_MS);
        return url;
      })
      .finally(() => {
        if (imageInflight.get(slot) === run) imageInflight.delete(slot);
      });
    imageInflight.set(slot, run);
    return run;
  }

  async function refreshRemoteAutoIcon(
    scope: ProjectIconCacheScope,
    deviceId: string,
    projectKey: string,
    entryKey: string,
    previous: CachedRemoteAutoIconEntry | null,
  ): Promise<AutomaticProjectIcon | null> {
    const slot = `${scope.key}\n${deviceId}\n${projectKey}`;
    if ((autoFailedUntil.get(slot) ?? 0) > now()) {
      return previous
        ? { image: previous.icon, source: previous.source, kind: previous.kind, candidate: previous.candidate }
        : null;
    }
    const pending = autoInflight.get(slot);
    if (pending) return pending;

    const generation = deviceGenerations.get(deviceId) ?? 0;
    const run = (async (): Promise<AutomaticProjectIcon | null> => {
      const raw = await deps.fetchRemoteAutoIcon(deviceId, projectKey, scope.assertCurrent);
      if ((deviceGenerations.get(deviceId) ?? 0) !== generation) return null;
      const parsed = parseAutomaticProjectIcon(raw);
      if (!parsed) throw new Error('Invalid automatic project icon');
      let localIcon: string | null = null;
      if (parsed.image) {
        const bytes = decodeProjectImageDraft(parsed.image);
        const mimeType = bytes ? deps.sniff(bytes) : null;
        if (bytes && mimeType?.startsWith('image/')) {
          const contentHash = createHash('sha256').update(bytes).digest('hex');
          scope.assertCurrent();
          localIcon = await scope.putBlob(`${PROJECT_ICON_CACHE}:auto:${deviceId}:${contentHash}`, bytes, mimeType);
        }
      }
      if ((deviceGenerations.get(deviceId) ?? 0) !== generation) return null;
      scope.assertCurrent();
      const nextEntry: CachedRemoteAutoIconEntry = {
        icon: localIcon,
        source: parsed.source,
        kind: parsed.kind,
        candidate: parsed.candidate,
        checkedAt: now(),
      };
      await scope.writeAutoEntry(entryKey, nextEntry).catch(() => undefined);
      autoFailedUntil.delete(slot);
      return {
        image: localIcon,
        source: nextEntry.source,
        kind: nextEntry.kind,
        candidate: nextEntry.candidate,
      };
    })()
      .catch(() => {
        autoFailedUntil.set(slot, now() + PROJECT_ICON_FAILURE_BACKOFF_MS);
        return previous
          ? { image: previous.icon, source: previous.source, kind: previous.kind, candidate: previous.candidate }
          : null;
      })
      .finally(() => {
        if (autoInflight.get(slot) === run) autoInflight.delete(slot);
      });
    autoInflight.set(slot, run);
    return run;
  }

  async function resolveAutoIcon(request: CachedProjectAutoIconRequest): Promise<AutomaticProjectIcon | null> {
    if (!request.projectKey) return null;
    const deviceId = request.deviceId?.trim() || null;
    if (!deviceId) {
      const cached = deps.readLocalAutoEntry(request.projectKey);
      if (cached && cached.fresh) {
        const validImage = cached.icon ? await deps.localBlob(cached.icon).catch(() => null) : null;
        if (!cached.icon || validImage) {
          return {
            image: validImage,
            source: cached.source,
            kind: cached.kind,
            candidate: cached.candidate,
          };
        }
      }
      if (request.fetch === false) return null;
      const resolved = await deps.resolveLocalAutoIcon(request.projectKey).catch(() => null);
      if (!resolved) return null;
      // Prefer the local cindy-media:// URL persisted by resolveLocalAutoIcon to avoid passing 200KB base64.
      const updated = deps.readLocalAutoEntry(request.projectKey);
      if (updated?.icon) {
        const localUrl = await deps.localBlob(updated.icon).catch(() => null);
        if (localUrl) {
          return {
            image: localUrl,
            source: resolved.source,
            kind: resolved.kind,
            candidate: resolved.candidate,
          };
        }
      }
      return resolved;
    }

    const scope = deps.scope();
    const entryKey = remoteProjectAutoEntryKey(deviceId, request.projectKey);
    const existing = scope.readAutoEntry(entryKey);
    if (existing) {
      const validImage = existing.icon ? await deps.localBlob(existing.icon).catch(() => null) : null;
      if (!existing.icon || validImage) {
        const ttl = existing.icon ? PROJECT_AUTO_ICON_HIT_TTL_MS : PROJECT_AUTO_ICON_MISS_TTL_MS;
        const fresh = now() - existing.checkedAt < ttl;
        if (!fresh && request.fetch !== false) {
          // Stale-while-revalidate: paint cached local icon immediately, refresh quietly in background.
          void refreshRemoteAutoIcon(scope, deviceId, request.projectKey, entryKey, existing);
        }
        return {
          image: validImage,
          source: existing.source,
          kind: existing.kind,
          candidate: existing.candidate,
        };
      }
    }
    if (request.fetch === false) return null;
    return refreshRemoteAutoIcon(scope, deviceId, request.projectKey, entryKey, null);
  }

  return {
    resolveImage,
    resolveAutoIcon,
    async clearDevice(deviceId: string): Promise<void> {
      const trimmed = deviceId.trim();
      if (!trimmed) return;
      clearMemoryForDevice(trimmed);
      await deps.clearRemoteAutoEntriesForDevice(trimmed).catch(() => undefined);
    },
    async clearAll(): Promise<void> {
      imageInflight.clear();
      imageFailedUntil.clear();
      autoInflight.clear();
      autoFailedUntil.clear();
      deviceGenerations.clear();
      await deps.clearAllRemoteAutoEntries().catch(() => undefined);
    },
  };
}

export type ProjectIconCache = ReturnType<typeof createProjectIconCache>;
