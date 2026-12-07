/**
 * Local persistent disk cache for server plugin marketplace icons indexed by content `sha256`.
 *
 * Marketplace icon URLs (`url` / `thumbnailUrl`) are short-lived presigned HTTPS links that
 * rotate across refreshes and restarts, defeating Chromium's HTTP URL cache. Storing raster
 * icons in `cindy-media` integration cache under `plugin-market-icon:<variant>:<sha256>` lets
 * subsequent renders and restarts resolve straight to immutable `cindy-media://blobs/<hash>.<ext>`
 * with zero network traffic.
 */
import { createHash } from 'node:crypto';

export const PLUGIN_MARKET_ICON_CACHE = 'plugin-market-icon';
export const PLUGIN_MARKET_ICON_MAX_BYTES = 1024 * 1024;
const FAILURE_BACKOFF_MS = 60_000;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type PluginMarketIconVariant = 'thumb' | 'full';

export interface PluginMarketServerIconScope {
  key: string;
  get: (cacheKey: string) => Promise<string | null>;
  put: (cacheKey: string, bytes: Uint8Array, mimeType: string) => Promise<string>;
}

export interface PluginMarketServerIconCacheDeps {
  scope: () => PluginMarketServerIconScope;
  fetchPublic: (url: string) => Promise<{ buffer: Uint8Array; mimeType?: string }>;
  sniff: (bytes: Uint8Array) => string | null;
  now?: () => number;
}

export interface PluginMarketServerIconRequest {
  sha256: string;
  variant: PluginMarketIconVariant;
  url?: string | null;
  fetch?: boolean;
}

export function pluginMarketServerIconKey(
  sha256: string,
  variant: PluginMarketIconVariant,
): string | null {
  if (!SHA256_RE.test(sha256) || (variant !== 'thumb' && variant !== 'full')) return null;
  return `${PLUGIN_MARKET_ICON_CACHE}:${variant}:${sha256}`;
}

function validHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function createPluginMarketServerIconCache(deps: PluginMarketServerIconCacheDeps) {
  const now = deps.now ?? Date.now;
  const inflight = new Map<string, Promise<string | null>>();
  const failedUntil = new Map<string, number>();

  async function resolve(request: PluginMarketServerIconRequest): Promise<string | null> {
    const key = pluginMarketServerIconKey(request.sha256, request.variant);
    if (!key) return null;
    const scope = deps.scope();
    const hit = await scope.get(key).catch(() => null);
    if (hit) return hit;
    const url = validHttpsUrl(request.url);
    if (!request.fetch || !url) return null;

    const slot = `${scope.key}\n${key}`;
    if ((failedUntil.get(slot) ?? 0) > now()) return null;
    const pending = inflight.get(slot);
    if (pending) return pending;

    const run = (async (): Promise<string | null> => {
      const fetched = await deps.fetchPublic(url);
      if (fetched.buffer.byteLength === 0 || fetched.buffer.byteLength > PLUGIN_MARKET_ICON_MAX_BYTES) {
        return null;
      }
      if (request.variant === 'full') {
        const actual = createHash('sha256').update(fetched.buffer).digest('hex');
        if (actual !== request.sha256) return null;
      }
      const mimeType = deps.sniff(fetched.buffer);
      if (!mimeType?.startsWith('image/')) return null;
      return scope.put(key, fetched.buffer, mimeType);
    })()
      .catch(() => null)
      .then((cachedUrl) => {
        if (cachedUrl) failedUntil.delete(slot);
        else failedUntil.set(slot, now() + FAILURE_BACKOFF_MS);
        return cachedUrl;
      })
      .finally(() => {
        if (inflight.get(slot) === run) inflight.delete(slot);
      });
    inflight.set(slot, run);
    return run;
  }

  return { resolve };
}

export type PluginMarketServerIconCache = ReturnType<typeof createPluginMarketServerIconCache>;
