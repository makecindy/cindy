import { addAbortListener } from 'node:events';
import {
  extractGraphqlSamlSsoOrganization,
  parseGithubSsoHeader,
} from './githubSso.js';
import { SharedRead } from './sharedRead.js';
import type {
  GithubRateLimitBucket,
  SharedGithubRateLimitStore,
  SharedRateLimitBucketState,
} from './sharedGithubRateLimit';

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 60 * 60_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 6;
const MAX_CACHE_ENTRIES = 1_000;

export type GithubRateLimitPressure = 'normal' | 'low' | 'critical' | 'exhausted';

export interface GithubRateLimitStatus {
  level: GithubRateLimitPressure;
  remaining?: number;
  limit?: number;
  resetAt?: number;
}

export interface GithubReadTransportOptions {
  sharedRateLimit?: SharedGithubRateLimitStore | null;
}

interface QuotaEntry {
  remaining: number;
  limit: number;
  resetAt: number;
  observedAt: number;
}

const PRESSURE_RANK: Record<GithubRateLimitPressure, number> = {
  normal: 0,
  low: 1,
  critical: 2,
  exhausted: 3,
};

function classifyQuotaPressure(remaining: number, limit: number): GithubRateLimitPressure {
  if (remaining === 0) return 'exhausted';
  if (remaining <= Math.max(50, Math.floor(limit * 0.05))) return 'critical';
  if (remaining <= Math.max(200, Math.floor(limit * 0.2))) return 'low';
  return 'normal';
}

function rateLimitBucket(path: string): GithubRateLimitBucket {
  return path === '/graphql' || path.startsWith('/graphql?') ? 'graphql' : 'rest';
}

function bucketFromHeader(resource: string | null, fallback: GithubRateLimitBucket): GithubRateLimitBucket {
  const trimmed = resource?.trim().toLowerCase();
  if (trimmed === 'graphql') return 'graphql';
  if (trimmed === 'core') return 'rest';
  return fallback;
}

function parseRetryAfterMs(raw: string | null, now: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return now + seconds * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > now) return dateMs;
  return null;
}

function rateLimitedError(retryAfterMs?: number): Error {
  return Object.assign(new Error('GITHUB_RATE_LIMITED'), {
    code: 'GITHUB_RATE_LIMITED',
    rateLimited: true,
    ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { retryAfterMs } : {}),
  });
}

function samlSsoRequiredError(organization?: string): Error {
  return Object.assign(new Error('GITHUB_SAML_SSO_REQUIRED'), {
    status: 403,
    code: 'GITHUB_SAML_SSO_REQUIRED',
    ...(organization ? { organization } : {}),
  });
}

function isGraphqlRateLimitedPayload(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !Array.isArray((data as { errors?: unknown }).errors)) {
    return false;
  }
  return (data as { errors: unknown[] }).errors.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const err = entry as { type?: unknown; message?: unknown };
    return (
      (typeof err.type === 'string' && err.type.toUpperCase() === 'RATE_LIMITED') ||
      (typeof err.message === 'string' && /rate limit/i.test(err.message))
    );
  });
}

export class GithubReadTransport {
  private cache = new Map<string, { data: unknown; etag: string | null; observedAt: number }>();
  private pending = new Map<string, { shared: SharedRead; task: Promise<unknown> }>();
  private generation = 0;
  private observations = new WeakMap<object, number>();
  observedAt(data: unknown): number {
    return data && typeof data === 'object'
      ? (this.observations.get(data) ?? this.now())
      : this.now();
  }
  private retryAt = new Map<string, number>();
  private quota = new Map<string, QuotaEntry>();
  private activeRequests = 0;
  private waitQueue: Array<(acquired: boolean) => void> = [];
  private readonly maxConcurrent: number;
  private readonly maxCacheEntries: number;
  private readonly sharedRateLimit: SharedGithubRateLimitStore | null;
  private invalidatedAt = 0;
  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly now = Date.now,
    maxConcurrent = DEFAULT_MAX_CONCURRENT_REQUESTS,
    maxCacheEntries = MAX_CACHE_ENTRIES,
    options?: GithubReadTransportOptions,
  ) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.maxCacheEntries = Math.max(1, Math.floor(maxCacheEntries));
    this.sharedRateLimit = options?.sharedRateLimit ?? null;
  }

  private putCache(
    key: string,
    entry: { data: unknown; etag: string | null; observedAt: number },
  ): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxCacheEntries) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, entry);
  }

  invalidate(): void {
    this.generation++;
    this.invalidatedAt = this.now();
    this.cache.clear();
    this.pending.clear();
    this.retryAt.clear();
    this.quota.clear();
    this.sharedRateLimit?.clearMemoryCache(this.invalidatedAt);
    const waiters = this.waitQueue.splice(0);
    for (const wake of waiters) wake(false);
  }

  async refreshSharedRateLimit(force = false): Promise<void> {
    await this.sharedRateLimit?.refresh(this.now(), force);
  }

  async flushSharedRateLimitWrites(): Promise<void> {
    await this.sharedRateLimit?.flush();
  }

  private getSharedBucket(
    bucket: GithubRateLimitBucket,
    now: number,
  ): SharedRateLimitBucketState | undefined {
    const snapshot = this.sharedRateLimit?.readCached(now);
    if (!snapshot) return undefined;
    const entry = snapshot.buckets[bucket];
    if (!entry) return undefined;
    if (this.invalidatedAt > 0 && entry.updatedAt < this.invalidatedAt) {
      return undefined;
    }
    return entry;
  }

  private recordQuota(
    scope: string,
    fallbackBucket: GithubRateLimitBucket,
    headers: Headers,
  ): { bucket: GithubRateLimitBucket; entry: QuotaEntry; pressureChanged: boolean } | null {
    const rawRemaining = headers.get('x-ratelimit-remaining');
    const rawLimit = headers.get('x-ratelimit-limit');
    const rawReset = headers.get('x-ratelimit-reset');
    if (rawRemaining === null || rawLimit === null || rawReset === null) return null;
    const remaining = Number(rawRemaining.trim());
    const limit = Number(rawLimit.trim());
    const resetSec = Number(rawReset.trim());
    if (
      !Number.isFinite(remaining) || remaining < 0 ||
      !Number.isFinite(limit) || limit <= 0 ||
      !Number.isFinite(resetSec) || resetSec <= 0
    ) {
      return null;
    }
    const bucket = bucketFromHeader(headers.get('x-ratelimit-resource'), fallbackBucket);
    const prevPressure = this.getRateLimitPressure(scope, bucket).level;
    const now = this.now();
    const entry: QuotaEntry = {
      remaining: Math.floor(remaining),
      limit: Math.floor(limit),
      resetAt: resetSec * 1000,
      observedAt: now,
    };
    this.quota.set(`${scope}:${bucket}`, entry);
    const nextPressure = classifyQuotaPressure(entry.remaining, entry.limit);
    return { bucket, entry, pressureChanged: nextPressure !== prevPressure };
  }

  getRateLimitPressure(
    scope: string,
    bucket: GithubRateLimitBucket = 'rest',
  ): GithubRateLimitStatus {
    const now = this.now();
    const local = this.quota.get(`${scope}:${bucket}`);
    const freshLocal = local && local.resetAt > now ? local : undefined;
    const shared = this.getSharedBucket(bucket, now);
    const freshShared =
      shared &&
      shared.remaining !== undefined &&
      shared.limit !== undefined &&
      shared.resetAt !== undefined &&
      shared.resetAt > now
        ? {
            remaining: shared.remaining,
            limit: shared.limit,
            resetAt: shared.resetAt,
            observedAt: shared.updatedAt,
          }
        : undefined;

    let effective = freshLocal;
    if (freshShared && !freshLocal) {
      effective = freshShared;
    } else if (freshShared && freshLocal) {
      if (freshShared.observedAt > freshLocal.observedAt) {
        effective = freshShared;
      } else if (
        freshShared.observedAt === freshLocal.observedAt &&
        Math.abs(freshShared.resetAt - freshLocal.resetAt) < 60_000 &&
        freshShared.remaining < freshLocal.remaining
      ) {
        effective = freshShared;
      }
    }

    if (this.isRateLimited(scope, bucket)) {
      const sharedReset = shared && shared.until > now ? (shared.resetAt ?? shared.until) : undefined;
      return {
        level: 'exhausted',
        ...(effective
          ? { remaining: effective.remaining, limit: effective.limit, resetAt: effective.resetAt }
          : sharedReset !== undefined
            ? { resetAt: sharedReset }
            : {}),
      };
    }
    if (!effective) return { level: 'normal' };
    const { remaining, limit, resetAt } = effective;
    return {
      level: classifyQuotaPressure(remaining, limit),
      remaining,
      limit,
      resetAt,
    };
  }

  getCombinedRateLimitPressure(scope: string): GithubRateLimitPressure {
    const rest = this.getRateLimitPressure(scope, 'rest').level;
    const gql = this.getRateLimitPressure(scope, 'graphql').level;
    return PRESSURE_RANK[gql] >= PRESSURE_RANK[rest] ? gql : rest;
  }

  private rateLimitRemainingMs(scope: string, bucket: GithubRateLimitBucket): number {
    const now = this.now();
    const shared = this.getSharedBucket(bucket, now);
    const until = Math.max(
      this.retryAt.get(scope) ?? 0,
      this.retryAt.get(`${scope}:${bucket}`) ?? 0,
      shared && shared.until > now ? shared.until : 0,
    );
    return Math.max(0, until - now);
  }

  private isRateLimited(scope: string, bucket: GithubRateLimitBucket): boolean {
    return this.rateLimitRemainingMs(scope, bucket) > 0;
  }

  private recordRateLimit(
    scope: string,
    bucket: GithubRateLimitBucket,
    headers: Headers,
    primaryExhausted: boolean,
    quotaEntry?: QuotaEntry,
  ): number {
    const now = this.now();
    const maxUntil = now + MAX_RATE_LIMIT_BACKOFF_MS;
    const rawRetryAfter = parseRetryAfterMs(headers.get('retry-after'), now);
    const retryAfterMs = rawRetryAfter !== null ? Math.min(rawRetryAfter, maxUntil) : null;
    let effectiveUntil: number;
    if (primaryExhausted) {
      const resetSec = Number(headers.get('x-ratelimit-reset'));
      const rawResetMs = Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : 0;
      const resetMs = rawResetMs > 0 ? Math.min(rawResetMs, maxUntil) : 0;
      const until = Math.max(resetMs, retryAfterMs ?? 0);
      const bucketKey = `${scope}:${bucket}`;
      effectiveUntil = Math.max(
        this.retryAt.get(bucketKey) ?? 0,
        until > now ? until : now + DEFAULT_RATE_LIMIT_BACKOFF_MS,
      );
      this.retryAt.set(bucketKey, effectiveUntil);
    } else {
      const until = retryAfterMs ?? now + DEFAULT_RATE_LIMIT_BACKOFF_MS;
      effectiveUntil = Math.max(this.retryAt.get(scope) ?? 0, until);
      this.retryAt.set(scope, effectiveUntil);
    }
    void this.sharedRateLimit
      ?.record({
        bucket,
        until: effectiveUntil,
        ...(quotaEntry
          ? { remaining: quotaEntry.remaining, limit: quotaEntry.limit, resetAt: quotaEntry.resetAt }
          : primaryExhausted
            ? { remaining: 0, resetAt: effectiveUntil }
            : {}),
        immediate: true,
        now,
      })
      .catch(() => undefined);
    return effectiveUntil;
  }

  private waitForSlot(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    return new Promise<boolean>((resolve) => {
      const listener = addAbortListener(signal, () => {
        const index = this.waitQueue.indexOf(wake);
        if (index >= 0) this.waitQueue.splice(index, 1);
        wake(false);
      });
      const wake = (acquired: boolean) => {
        listener[Symbol.dispose]();
        resolve(acquired);
      };
      this.waitQueue.push(wake);
    });
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift();
    if (next) {
      next(true);
      return;
    }
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }

  async read(
    scope: string,
    token: string,
    path: string,
    options: { body?: unknown; ttl?: number; refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    const key = `${scope}:${path}:${JSON.stringify(options.body ?? null)}`;
    const cached = this.cache.get(key);
    if (!options.refresh && cached && cached.observedAt + (options.ttl ?? 60_000) > this.now()) {
      this.putCache(key, cached);
      return cached.data;
    }
    const existing = this.pending.get(key);
    if (existing && !existing.shared.signal.aborted) return existing.shared.wait(existing.task, options.signal);
    const shared = new SharedRead();
    const signal = shared.signal;
    const generation = this.generation;
    const bucket = rateLimitBucket(path);
    const operation = (async () => {
      if (this.sharedRateLimit && !this.sharedRateLimit.isCacheFresh(this.now())) {
        await this.refreshSharedRateLimit();
        if (generation !== this.generation) throw new Error('GITHUB_AUTH_CHANGED');
      }
      signal.throwIfAborted();
      const initialRateLimitMs = this.rateLimitRemainingMs(scope, bucket);
      if (initialRateLimitMs > 0) throw rateLimitedError(initialRateLimitMs);
      if (this.activeRequests < this.maxConcurrent) {
        this.activeRequests += 1;
      } else {
        const acquired = await this.waitForSlot(signal);
        if (!acquired) {
          signal.throwIfAborted();
          throw new Error('GITHUB_AUTH_CHANGED');
        }
      }
      try {
        signal.throwIfAborted();
        if (generation !== this.generation) throw new Error('GITHUB_AUTH_CHANGED');
        const queuedRateLimitMs = this.rateLimitRemainingMs(scope, bucket);
        if (queuedRateLimitMs > 0) throw rateLimitedError(queuedRateLimitMs);
        const response = await this.fetchImpl(`https://api.github.com${path}`, {
          method: options.body ? 'POST' : 'GET',
          redirect: 'error',
          signal: AbortSignal.any([AbortSignal.timeout(30_000), signal]),
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(!options.body && cached?.etag ? { 'If-None-Match': cached.etag } : {}),
          },
          ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        });
        signal.throwIfAborted();
        if (generation !== this.generation) throw new Error('GITHUB_AUTH_CHANGED');
        const quotaUpdate = this.recordQuota(scope, bucket, response.headers);
        const effectiveBucket = quotaUpdate?.bucket ?? bucket;
        const primaryExhausted = response.headers.get('x-ratelimit-remaining')?.trim() === '0';
        const hasRetryAfter = response.headers.has('retry-after');
        const httpRateLimited =
          (response.status !== 304 && primaryExhausted) ||
          response.status === 429 ||
          (response.status === 403 && hasRetryAfter);
        let rateLimitUntil: number | undefined;
        if (httpRateLimited) {
          rateLimitUntil = this.recordRateLimit(scope, effectiveBucket, response.headers, primaryExhausted, quotaUpdate?.entry);
        } else if (quotaUpdate && response.status !== 304) {
          void this.sharedRateLimit
            ?.record({
              bucket: quotaUpdate.bucket,
              remaining: quotaUpdate.entry.remaining,
              limit: quotaUpdate.entry.limit,
              resetAt: quotaUpdate.entry.resetAt,
              immediate: quotaUpdate.pressureChanged,
              now: quotaUpdate.entry.observedAt,
            })
            .catch(() => undefined);
        }
        if (response.status === 304 && cached) {
          cached.observedAt = this.now();
          this.putCache(key, cached);
          if (cached.data && typeof cached.data === 'object')
            this.observations.set(cached.data, cached.observedAt);
          return cached.data;
        }
        if (!response.ok) {
          if (response.status === 403) {
            const sso = parseGithubSsoHeader(response.headers.get('x-github-sso'));
            if (sso?.kind === 'required') {
              await response.body?.cancel().catch(() => {});
              throw samlSsoRequiredError(sso.organization);
            }
          }
          const retryAfterMs =
            httpRateLimited && rateLimitUntil !== undefined
              ? Math.max(0, rateLimitUntil - this.now())
              : undefined;
          throw Object.assign(new Error(`GITHUB_HTTP_${response.status}`), {
            status: response.status,
            ...(httpRateLimited
              ? {
                  rateLimited: true,
                  ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { retryAfterMs } : {}),
                }
              : {}),
          });
        }
        const data: unknown = await response.json();
        signal.throwIfAborted();
        if (generation !== this.generation) throw new Error('GITHUB_AUTH_CHANGED');
        if (bucket === 'graphql' && isGraphqlRateLimitedPayload(data)) {
          if (!httpRateLimited) {
            rateLimitUntil = this.recordRateLimit(scope, effectiveBucket, response.headers, primaryExhausted, quotaUpdate?.entry);
          }
          this.cache.delete(key);
          throw rateLimitedError(
            rateLimitUntil !== undefined ? Math.max(0, rateLimitUntil - this.now()) : undefined,
          );
        }
        if (bucket === 'graphql') {
          const samlOrg = extractGraphqlSamlSsoOrganization(data);
          if (samlOrg !== null) {
            this.cache.delete(key);
            throw samlSsoRequiredError(samlOrg || undefined);
          }
        }
        const observedAt = this.now();
        if (data && typeof data === 'object') this.observations.set(data, observedAt);
        const etag = response.headers.get('etag');
        const ttl = options.ttl ?? 60_000;
        const reusable = ttl > 0 || (!options.body && Boolean(etag));
        if (!reusable || JSON.stringify(data).length > 2_000_000) {
          this.cache.delete(key);
          return data;
        }
        this.putCache(key, { data, etag, observedAt });
        return data;
      } finally {
        this.releaseSlot();
      }
    })().finally(() => {
      if (this.pending.get(key)?.task === operation) this.pending.delete(key);
    });
    this.pending.set(key, { shared, task: operation });
    return shared.wait(operation, options.signal);
  }
}
