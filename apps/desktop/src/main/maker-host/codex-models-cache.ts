import { createHash } from 'node:crypto';
import type { ResponseObserver, RoutingDecision, RoutingTransform } from '@cindy/anthropic-compat-proxy';
import { decompressBufferSync, parseContentEncoding } from './model-usage-pricing.js';

export const CODEX_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
export const CODEX_MODELS_CACHE_MAX_ENTRIES = 64;
export const CODEX_MODELS_CACHE_MAX_BODY_BYTES = 4 * 1024 * 1024;
const CODEX_MODELS_INFLIGHT_LEADER_TIMEOUT_MS = 10_000;
const CODEX_MODELS_INFLIGHT_FOLLOWER_TIMEOUT_MS = 4_500;

export interface CachedCodexModelsEntry {
  readonly body: Buffer;
  readonly etag?: string;
  cachedAt: number;
}

export interface CodexModelsInFlightLeader {
  readonly key: string;
  readonly settle: (entry: CachedCodexModelsEntry | null) => void;
}

export type CodexModelsFetchRole =
  | { readonly role: 'leader'; readonly settle: (entry: CachedCodexModelsEntry | null) => void }
  | { readonly role: 'follower'; readonly wait: () => Promise<CachedCodexModelsEntry | null> };

export interface CodexModelsCatalogCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxBodyBytes?: number;
  inFlightLeaderTimeoutMs?: number;
  inFlightFollowerTimeoutMs?: number;
  now?: () => number;
}

export interface CodexModelsCatalogCache {
  readonly maxBodyBytes: number;
  getFresh: (key: string) => CachedCodexModelsEntry | null;
  set: (key: string, entry: { body: Buffer; etag?: string; cachedAt?: number }) => CachedCodexModelsEntry;
  refreshTimestamp: (key: string, etag?: string) => CachedCodexModelsEntry | null;
  delete: (key: string) => void;
  beginFetch: (key: string) => CodexModelsFetchRole;
  clear: () => void;
  size: () => number;
}

interface InFlightSlot {
  readonly promise: Promise<CachedCodexModelsEntry | null>;
  readonly settle: (entry: CachedCodexModelsEntry | null) => void;
}

const MODELS_CATALOG_PATH_RE = /^\/(?:v1\/)?models\/?$/;

export function isCodexModelsCatalogPath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? '';
  return MODELS_CATALOG_PATH_RE.test(pathname);
}

function normalizeModelsCatalogUrl(url: string): string {
  const qIndex = url.indexOf('?');
  const rawPath = qIndex === -1 ? url : url.slice(0, qIndex);
  const query = qIndex === -1 ? '' : url.slice(qIndex);
  const normalizedPath = rawPath.replace(/\/+$/, '') || '/';
  return `${normalizedPath}${query}`;
}

export function normalizeModelsUpstreamBase(upstreamBase: string): string | null {
  try {
    const parsed = new URL(upstreamBase);
    const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${basePath}${parsed.search}`;
  } catch {
    return null;
  }
}

function mergeLowercaseHeaders(
  headers: Readonly<Record<string, string>>,
  headerOverride?: Readonly<Record<string, string>>,
  headerDelete?: readonly string[],
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    merged[key.toLowerCase()] = value;
  }
  if (headerOverride) {
    for (const [key, value] of Object.entries(headerOverride)) {
      merged[key.toLowerCase()] = value;
    }
  }
  if (headerDelete) {
    for (const key of headerDelete) {
      delete merged[key.toLowerCase()];
    }
  }
  return merged;
}

export function buildCodexModelsCacheKey(
  upstreamBase: string,
  url: string,
  headers: Readonly<Record<string, string>>,
  decision?: Pick<RoutingDecision, 'headerOverride' | 'headerDelete'> | null,
): string | null {
  if (!isCodexModelsCatalogPath(url)) return null;
  const normalizedBase = normalizeModelsUpstreamBase(upstreamBase);
  if (!normalizedBase) return null;
  const merged = mergeLowercaseHeaders(headers, decision?.headerOverride, decision?.headerDelete);
  const authorization = (merged.authorization ?? '').trim();
  const xApiKey = (merged['x-api-key'] ?? '').trim();
  if (!authorization && !xApiKey) return null;
  const accountId = (merged['chatgpt-account-id'] ?? '').trim();
  const organization = (merged['openai-organization'] ?? '').trim();
  const project = (merged['openai-project'] ?? '').trim();
  const normalizedUrl = normalizeModelsCatalogUrl(url);
  return createHash('sha256')
    .update(JSON.stringify([
      normalizedBase,
      normalizedUrl,
      authorization,
      accountId,
      xApiKey,
      organization,
      project,
    ]))
    .digest('hex');
}

function stripWeakEtagPrefix(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

export function etagMatchesIfNoneMatch(
  cachedEtag: string | undefined,
  ifNoneMatch: string | undefined,
): boolean {
  if (!cachedEtag || !ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const normalizedCached = stripWeakEtagPrefix(cachedEtag);
  return trimmed
    .split(',')
    .some((candidate) => stripWeakEtagPrefix(candidate) === normalizedCached);
}

function headerValueCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function requestBypassesCache(headers: Readonly<Record<string, string>>): boolean {
  if (headerValueCaseInsensitive(headers, 'if-none-match')) return false;
  const cacheControl = headerValueCaseInsensitive(headers, 'cache-control');
  if (!cacheControl) return false;
  return /\bno-cache\b/i.test(cacheControl);
}

export function parseValidatedModelsCatalogBody(
  raw: Buffer,
  contentEncoding: string | undefined,
): Buffer | null {
  if (raw.length === 0) return null;
  const encoding = parseContentEncoding(contentEncoding ?? '');
  if (encoding === 'unsupported') return null;
  const decompressed = encoding === 'identity' ? raw : decompressBufferSync(encoding, raw);
  if (!decompressed || decompressed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(decompressed.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const hasCodexModels = Array.isArray(record.models) && record.models.length > 0;
    const hasOpenAiData = Array.isArray(record.data) && record.data.length > 0;
    if (!hasCodexModels && !hasOpenAiData) return null;
    return decompressed;
  } catch {
    return null;
  }
}

export function createCodexModelsCatalogCache(
  options: CodexModelsCatalogCacheOptions = {},
): CodexModelsCatalogCache {
  const ttlMs = options.ttlMs ?? CODEX_MODELS_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? CODEX_MODELS_CACHE_MAX_ENTRIES;
  const maxBodyBytes = options.maxBodyBytes ?? CODEX_MODELS_CACHE_MAX_BODY_BYTES;
  const leaderTimeoutMs = options.inFlightLeaderTimeoutMs ?? CODEX_MODELS_INFLIGHT_LEADER_TIMEOUT_MS;
  const followerTimeoutMs = options.inFlightFollowerTimeoutMs ?? CODEX_MODELS_INFLIGHT_FOLLOWER_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  const entries = new Map<string, CachedCodexModelsEntry>();
  const inFlight = new Map<string, InFlightSlot>();

  const getFresh = (key: string): CachedCodexModelsEntry | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (now() - entry.cachedAt >= ttlMs) return null;
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  const set = (
    key: string,
    input: { body: Buffer; etag?: string; cachedAt?: number },
  ): CachedCodexModelsEntry => {
    const entry: CachedCodexModelsEntry = {
      body: input.body,
      ...(input.etag ? { etag: input.etag } : {}),
      cachedAt: input.cachedAt ?? now(),
    };
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    return entry;
  };

  const refreshTimestamp = (key: string, etag?: string): CachedCodexModelsEntry | null => {
    const existing = entries.get(key);
    if (!existing) return null;
    const updated: CachedCodexModelsEntry = {
      body: existing.body,
      ...(etag || existing.etag ? { etag: etag ?? existing.etag } : {}),
      cachedAt: now(),
    };
    entries.delete(key);
    entries.set(key, updated);
    return updated;
  };

  const remove = (key: string): void => {
    entries.delete(key);
  };

  const beginFetch = (key: string): CodexModelsFetchRole => {
    const existing = inFlight.get(key);
    if (existing) {
      return {
        role: 'follower',
        wait: () => new Promise<CachedCodexModelsEntry | null>((resolve) => {
          let done = false;
          const finish = (entry: CachedCodexModelsEntry | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(entry);
          };
          const timer = setTimeout(() => finish(null), followerTimeoutMs);
          timer.unref?.();
          void existing.promise.then(finish, () => finish(null));
        }),
      };
    }

    let resolveSlot!: (entry: CachedCodexModelsEntry | null) => void;
    const promise = new Promise<CachedCodexModelsEntry | null>((resolve) => {
      resolveSlot = resolve;
    });
    let settled = false;
    const settle = (entry: CachedCodexModelsEntry | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (inFlight.get(key) === slot) {
        inFlight.delete(key);
      }
      resolveSlot(entry);
    };
    const slot: InFlightSlot = { promise, settle };
    const timer = setTimeout(() => settle(null), leaderTimeoutMs);
    timer.unref?.();
    inFlight.set(key, slot);
    return { role: 'leader', settle };
  };

  const clear = (): void => {
    entries.clear();
    const active = Array.from(inFlight.values());
    inFlight.clear();
    for (const slot of active) {
      slot.settle(null);
    }
  };

  return {
    maxBodyBytes,
    getFresh,
    set,
    refreshTimestamp,
    delete: remove,
    beginFetch,
    clear,
    size: () => entries.size,
  };
}

function buildCachedModelsDecision(
  entry: CachedCodexModelsEntry,
  requestHeaders: Readonly<Record<string, string>>,
): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const ifNoneMatch = headerValueCaseInsensitive(requestHeaders, 'if-none-match');
      if (etagMatchesIfNoneMatch(entry.etag, ifNoneMatch)) {
        const headers: Record<string, string> = {
          'cache-control': 'private, no-store',
        };
        if (entry.etag) headers.etag = entry.etag;
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'content-length': String(entry.body.length),
        'cache-control': 'private, no-store',
      };
      if (entry.etag) headers.etag = entry.etag;
      res.writeHead(200, headers);
      res.end(entry.body);
    },
  };
}

export function wrapRoutingWithCodexModelsCache(
  inner: RoutingTransform,
  opts: {
    cache: CodexModelsCatalogCache;
    defaultUpstream: () => string;
    inFlightLeaders: WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>;
  },
): RoutingTransform {
  return (body, ctx) => {
    const decisionOrPromise = inner(body, ctx);
    if (ctx.method !== 'GET' || !isCodexModelsCatalogPath(ctx.url)) {
      return decisionOrPromise;
    }

    const applyCache = (decision: RoutingDecision | null): RoutingDecision | null | Promise<RoutingDecision | null> => {
      if (decision?.localHandler || decision?.pathOverride) return decision;
      if (decision?.dispatchGenerationValid && !decision.dispatchGenerationValid()) return decision;
      if (requestBypassesCache(ctx.headers)) return decision;
      const upstreamBase = decision?.upstreamOverride ?? opts.defaultUpstream();
      const cacheKey = buildCodexModelsCacheKey(upstreamBase, ctx.url, ctx.headers, decision);
      if (!cacheKey) return decision;

      const fresh = opts.cache.getFresh(cacheKey);
      if (fresh) {
        return buildCachedModelsDecision(fresh, ctx.headers);
      }

      const fetchRole = opts.cache.beginFetch(cacheKey);
      if (fetchRole.role === 'leader') {
        opts.inFlightLeaders.set(ctx.headers, { key: cacheKey, settle: fetchRole.settle });
        return decision;
      }

      return fetchRole.wait().then((coalesced) => {
        if (!coalesced) return decision;
        if (decision?.dispatchGenerationValid && !decision.dispatchGenerationValid()) return decision;
        return buildCachedModelsDecision(coalesced, ctx.headers);
      });
    };

    return decisionOrPromise instanceof Promise
      ? decisionOrPromise.then(applyCache)
      : applyCache(decisionOrPromise);
  };
}

export function createCodexModelsCatalogObserver(opts: {
  cache: CodexModelsCatalogCache;
  inFlightLeaders: WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>;
}): ResponseObserver {
  return (ctx) => {
    const leader = opts.inFlightLeaders.get(ctx.requestHeaders);
    if (leader) {
      opts.inFlightLeaders.delete(ctx.requestHeaders);
    }
    if (ctx.method !== 'GET' || !isCodexModelsCatalogPath(ctx.url)) {
      leader?.settle(null);
      return null;
    }
    const cacheKey = leader?.key
      ?? buildCodexModelsCacheKey(ctx.upstreamBase, ctx.url, ctx.outboundHeaders ?? ctx.requestHeaders);
    if (!cacheKey) {
      leader?.settle(null);
      return null;
    }

    if (ctx.status === 401 || ctx.status === 403) {
      opts.cache.delete(cacheKey);
      leader?.settle(null);
      return null;
    }

    if (ctx.status === 304) {
      const refreshed = opts.cache.refreshTimestamp(cacheKey, ctx.responseHeaders.etag);
      leader?.settle(refreshed);
      return null;
    }

    if (ctx.status !== 200) {
      leader?.settle(null);
      return null;
    }

    const contentType = (ctx.responseHeaders['content-type'] ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      leader?.settle(null);
      return null;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overflow = false;

    return {
      onData: (chunk) => {
        if (overflow) return;
        totalBytes += chunk.length;
        if (totalBytes > opts.cache.maxBodyBytes) {
          overflow = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      },
      onEnd: () => {
        if (overflow || totalBytes === 0) {
          leader?.settle(null);
          return;
        }
        const raw = Buffer.concat(chunks, totalBytes);
        const validated = parseValidatedModelsCatalogBody(raw, ctx.responseHeaders['content-encoding']);
        if (!validated) {
          leader?.settle(null);
          return;
        }
        const stored = opts.cache.set(cacheKey, {
          body: validated,
          etag: ctx.responseHeaders.etag,
        });
        leader?.settle(stored);
      },
      onError: () => {
        leader?.settle(null);
      },
    };
  };
}
