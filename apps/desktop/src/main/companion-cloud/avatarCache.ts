import { BOT_AVATAR_MAX_BYTES, isManagedBotAvatarUrl } from '../../shared/botAvatarValue.js';

export const COMPANION_AVATAR_CACHE = 'companion-avatar';

export interface CompanionAvatarScope {
  key: string;
  get: (cacheKey: string) => Promise<string | null>;
  put: (cacheKey: string, bytes: Uint8Array, mimeType: string) => Promise<string>;
}

export interface CompanionAvatarCacheDeps {
  localBlob: (url: string) => Promise<string | null>;
  scope: () => CompanionAvatarScope;
  fetchFromDevice: (deviceId: string, url: string) => Promise<{ buffer: Uint8Array; mimeType?: string }>;
  fetchPublic: (url: string) => Promise<{ buffer: Uint8Array; mimeType?: string }>;
  sniff: (bytes: Uint8Array) => string | null;
  shouldBackoff?: (error: unknown) => boolean;
  now?: () => number;
}

export interface CompanionAvatarRequest {
  avatar: string;
  deviceId?: string | null;
  fetch?: boolean;
}

const FAILURE_BACKOFF_MS = 60_000;
const BLOB_RE = /^cindy-media:\/\/blobs\/([0-9a-f]{64})\.[a-z0-9]+$/;

export function companionAvatarKey(avatar: string, deviceId?: string | null): string | null {
  if (avatar.startsWith('https://') && avatar.length <= 2048) return `${COMPANION_AVATAR_CACHE}:${avatar}`;
  const blob = isManagedBotAvatarUrl(avatar) ? BLOB_RE.exec(avatar) : null;
  return blob && deviceId ? `${COMPANION_AVATAR_CACHE}:blob:${blob[1]}` : null;
}

export function createCompanionAvatarCache(deps: CompanionAvatarCacheDeps) {
  const now = deps.now ?? Date.now;
  const inflight = new Map<string, Promise<string | null>>();
  const failedUntil = new Map<string, number>();

  async function lookup(scope: CompanionAvatarScope, request: CompanionAvatarRequest, key: string): Promise<string | null> {
    if (!request.avatar.startsWith('https://')) {
      const local = await deps.localBlob(request.avatar).catch(() => null);
      if (local) return local;
    }
    return scope.get(key).catch(() => null);
  }

  async function download(scope: CompanionAvatarScope, request: CompanionAvatarRequest, key: string): Promise<string | null> {
    const fetched = request.avatar.startsWith('https://')
      ? await deps.fetchPublic(request.avatar)
      : await deps.fetchFromDevice(request.deviceId!, request.avatar);
    if (fetched.buffer.byteLength === 0 || fetched.buffer.byteLength > BOT_AVATAR_MAX_BYTES) return null;
    const mimeType = deps.sniff(fetched.buffer);
    if (!mimeType?.startsWith('image/')) return null;
    return scope.put(key, fetched.buffer, mimeType);
  }

  return {
    async resolve(request: CompanionAvatarRequest): Promise<string | null> {
      const key = companionAvatarKey(request.avatar, request.deviceId);
      if (!key) return null;
      const scope = deps.scope();
      const hit = await lookup(scope, request, key);
      if (hit || !request.fetch) return hit;
      const slot = `${scope.key}\n${key}`;
      if ((failedUntil.get(slot) ?? 0) > now()) return null;
      const pending = inflight.get(slot);
      if (pending) return pending;
      const run = download(scope, request, key)
        .then((url) => {
          if (url) failedUntil.delete(slot); else failedUntil.set(slot, now() + FAILURE_BACKOFF_MS);
          return url;
        }, (error: unknown) => {
          if (deps.shouldBackoff?.(error) !== false) failedUntil.set(slot, now() + FAILURE_BACKOFF_MS);
          return null;
        })
        .finally(() => { inflight.delete(slot); });
      inflight.set(slot, run);
      return run;
    },
  };
}

export type CompanionAvatarCache = ReturnType<typeof createCompanionAvatarCache>;
