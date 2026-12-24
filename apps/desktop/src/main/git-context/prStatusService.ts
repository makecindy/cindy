import { randomUUID } from 'node:crypto';
import { createLogger } from '../logger.js';
import { SharedRead } from './sharedRead.js';
import type { GhCliTokenReadResult } from './ghCliTokenSource.js';
import {
  prStatusQuery,
  prStatusKey,
  type PrIdentity,
  type PrStatusResult,
} from '@cindy/maker-shared';
import type { PrChecksSummary } from '@cindy/maker-shared';
import type { GitlabAuthHeader, GlabTokenResult } from './glabCliTokenSource';
export type { PrStatusResult, PrStatusFailureReason } from '@cindy/maker-shared';

const log = createLogger('git-context/pr-status');

export type PrStatusKind = 'open' | 'draft' | 'merged' | 'closed';

export type PrStatusQuery = PrIdentity;

export function filterPrStatusQueriesForRefs(
  queries: readonly PrStatusQuery[],
  refs: readonly PrStatusQuery[],
): PrStatusQuery[] {
  const allowed = new Set(refs.map(prStatusKey));
  return queries.filter((query) => allowed.has(prStatusKey(query)));
}

export function withoutPrMetadata(result: PrStatusResult): PrStatusResult {
  if (!result.ok || result.metadata === undefined) return result;
  const { metadata: _metadata, ...rest } = result;
  return rest;
}

const MAX_BROADCAST_TRACKED = 500;

export function prStatusBroadcastDigest(result: PrStatusResult): string {
  const stripped = withoutPrMetadata(result);
  if (!stripped.ok) return `err:${stripped.reason}`;
  const { observedAt: _observedAt, revision: _revision, ...stable } = stripped;
  return JSON.stringify(stable);
}

export function createPrStatusBroadcastGate(broadcast: (status: PrStatusResult) => void): {
  observe: (query: PrStatusQuery, result: PrStatusResult) => void;
  reset: () => void;
} {
  const lastDigest = new Map<string, string>();
  return {
    observe(query, result) {
      const key = prStatusKey(query);
      if (!result.ok && result.reason !== 'not-found') {
        if (query.provider === 'gitlab' && result.authExpired) lastDigest.delete(key);
        return;
      }
      const digest = prStatusBroadcastDigest(result);
      if (lastDigest.get(key) === digest) return;
      lastDigest.delete(key);
      lastDigest.set(key, digest);
      if (lastDigest.size > MAX_BROADCAST_TRACKED) {
        lastDigest.delete(lastDigest.keys().next().value!);
      }
      broadcast(withoutPrMetadata(result));
    },
    reset() {
      lastDigest.clear();
    },
  };
}

export function prStatusVisuallyChanged(prev: PrStatusResult, next: PrStatusResult): boolean {
  if (!next.ok) return false;
  if (!prev.ok) return true;
  if (
    prev.status !== next.status ||
    (prev.mergeState ?? null) !== (next.mergeState ?? null) ||
    (prev.reviewDecision ?? null) !== (next.reviewDecision ?? null) ||
    (prev.unresolvedCount ?? null) !== (next.unresolvedCount ?? null) ||
    (prev.commentCount ?? null) !== (next.commentCount ?? null)
  ) {
    return true;
  }
  const a = prev.checks ?? null;
  const b = next.checks ?? null;
  if (a === b) return false;
  if (!a || !b) return true;
  return (
    a.total !== b.total ||
    a.failed !== b.failed ||
    a.passed !== b.passed ||
    a.pending !== b.pending ||
    a.skipped !== b.skipped
  );
}

export interface CachedOrWarmPrStatus {
  status?: PrStatusResult;
  warmed?: Promise<{ result: PrStatusResult; changed: boolean }>;
}

export interface PrRemoteState {
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  title: string;
  html_url: string;
  branch: string;
  unresolved_count?: number | null;
  comment_count?: number | null;
  checks?: PrChecksSummary | null;
  merge_state?: string | null;
  conflicts?: boolean | null;
  review_decision?: string | null;
  head_sha?: string;
  base_branch?: string;
  metadata?: Record<string, unknown>;
}

export interface PrStatusServiceDeps {
  readToken: () => Promise<
    GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' }
  >;
  invalidateGithubTokenCache?: () => void;
  readGitlabToken?: (host: string) => Promise<GlabTokenResult>;
  fetchGitlab?: (token: string, q: PrStatusQuery, signal: AbortSignal, authHeader?: GitlabAuthHeader) => Promise<PrRemoteState>;
  rejectGitlabToken?: (host: string) => void;
  invalidateGitlabTokenFailures?: () => void;
  fetchPr: (token: string, q: PrStatusQuery, signal: AbortSignal) => Promise<PrRemoteState>;
  fetchPrBatch?: (
    token: string,
    queries: readonly PrStatusQuery[],
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<{ ok: true; remote: PrRemoteState } | { ok: false; error: unknown }>>;
  cacheTtlMs?: number;
  mergedCacheTtlMs?: number;
  closedCacheTtlMs?: number;
  maxCacheEntries?: number;
  forbiddenCacheTtlMs?: number;
  forbiddenMaxBackoffTtlMs?: number;
  rateLimitBackoffTtlMs?: number;
  rateLimitMaxBackoffTtlMs?: number;
  eventCacheTtlMs?: (query: PrStatusQuery) => number | undefined;
  adaptiveCacheTtlMs?: (query: PrStatusQuery, scope: string) => number | undefined;
  staleTtlMs?: number;
  now?: () => number;
  scope?: () => Promise<string>;
  onInvalidated?: () => void;
  onObserved?: (query: PrStatusQuery, result: PrStatusResult) => void;
}

export function mapRemoteToStatus(remote: PrRemoteState): PrStatusKind {
  if (remote.merged || remote.merged_at) return 'merged';
  if (remote.state === 'closed') return 'closed';
  if (remote.draft) return 'draft';
  return 'open';
}

interface CacheEntry {
  result: PrStatusResult;
  fetchedAt: number;
  expiresAt: number;
  staleUntil: number;
}

type ForbiddenBackoffKind = 'permission' | 'rate-limit' | 'sso';

interface ForbiddenBackoffEntry {
  until: number;
  serverUntil: number;
  reason: 'fetch-failed' | 'gh-sso-required';
  kind: ForbiddenBackoffKind;
  attempts: number;
  status?: number;
  recordedSeq: number;
}

interface BackoffSignal {
  kind: ForbiddenBackoffKind;
  reason: 'fetch-failed' | 'gh-sso-required';
  status?: number;
  code?: string;
  credentialSource?: string;
  retryAfterMs?: number;
}

interface FetchErrorOutcome {
  result: PrStatusResult;
  backoff?: BackoffSignal;
  authSideEffect?: 'github-auth' | 'gitlab-401';
  warnLog?: {
    status?: number;
    code?: string;
    credentialSource?: string;
  };
}

const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CLOSED_TTL_MS = 30 * 60_000;
const DEFAULT_STALE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_FORBIDDEN_BACKOFF_TTL_MS = 60_000;
export const DEFAULT_FORBIDDEN_MAX_BACKOFF_TTL_MS = 30 * 60_000;
const DEFAULT_RATE_LIMIT_BACKOFF_TTL_MS = 30_000;
export const DEFAULT_RATE_LIMIT_MAX_BACKOFF_TTL_MS = 5 * 60_000;
const MAX_SERVER_RETRY_AFTER_MS = 60 * 60_000;
const MAX_FORBIDDEN_BACKOFF_ENTRIES = 200;
const MAX_BATCH = 10;

export class PrStatusService {
  private readonly deps: Required<Pick<PrStatusServiceDeps, 'readToken' | 'fetchPr'>> &
    PrStatusServiceDeps;
  private readonly ttlMs: number;
  private readonly mergedTtlMs: number;
  private readonly closedTtlMs: number;
  private readonly staleTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly forbiddenBackoffTtlMs: number;
  private readonly forbiddenMaxBackoffTtlMs: number;
  private readonly rateLimitBackoffTtlMs: number;
  private readonly rateLimitMaxBackoffTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly forbiddenBackoff = new Map<string, ForbiddenBackoffEntry>();
  private readonly lastSuccessSeq = new Map<string, number>();
  private readonly inFlight = new Map<string, { shared: SharedRead; task: Promise<PrStatusResult> }>();
  private hasGithubAuthFailure = false;
  private hasGitlabAuthFailure = false;
  private generation = 0;
  private mutationSeq = 0;
  private githubAuthResetSeq = 0;
  private gitlabAuthResetSeq = 0;
  private scope = '';

  invalidate(): void {
    this.generation += 1;
    this.mutationSeq += 1;
    this.githubAuthResetSeq = 0;
    this.gitlabAuthResetSeq = 0;
    this.deps.onInvalidated?.();
    this.cache.clear();
    this.forbiddenBackoff.clear();
    this.lastSuccessSeq.clear();
    this.inFlight.clear();
    this.hasGithubAuthFailure = false;
    this.hasGitlabAuthFailure = false;
  }

  invalidateGithubAuthFailures(): void {
    const hasGithubSsoBackoff = [...this.forbiddenBackoff.entries()].some(
      ([key, entry]) => key.startsWith('github:') && entry.kind === 'sso',
    );
    if (!this.hasGithubAuthFailure && !hasGithubSsoBackoff) return;
    this.hasGithubAuthFailure = false;
    this.githubAuthResetSeq = ++this.mutationSeq;
    for (const [key, entry] of [...this.forbiddenBackoff.entries()]) {
      if (key.startsWith('github:') && entry.kind !== 'rate-limit') {
        this.forbiddenBackoff.delete(key);
      }
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith('github:')) this.inFlight.delete(key);
    }
    this.deps.invalidateGithubTokenCache?.();
  }

  invalidateGitlabAuthFailures(): void {
    this.deps.invalidateGitlabTokenFailures?.();
    let clearedAuthCache = false;
    for (const [key, { result }] of this.cache) {
      if (
        result.provider === 'gitlab' &&
        !result.ok &&
        (result.authExpired === true ||
          result.reason === 'glab-missing' ||
          result.reason === 'glab-not-logged-in')
      ) {
        this.cache.delete(key);
        clearedAuthCache = true;
      }
    }
    if (this.hasGitlabAuthFailure || clearedAuthCache) {
      this.hasGitlabAuthFailure = false;
      this.gitlabAuthResetSeq = ++this.mutationSeq;
      for (const [key, entry] of [...this.forbiddenBackoff.entries()]) {
        if (key.startsWith('gitlab:') && entry.kind !== 'rate-limit') {
          this.forbiddenBackoff.delete(key);
        }
      }
      for (const key of [...this.inFlight.keys()]) {
        if (key.startsWith('gitlab:')) this.inFlight.delete(key);
      }
    }
  }

  constructor(deps: PrStatusServiceDeps) {
    this.deps = deps;
    this.ttlMs = deps.cacheTtlMs ?? DEFAULT_TTL_MS;
    this.mergedTtlMs = Math.max(this.ttlMs, deps.mergedCacheTtlMs ?? DEFAULT_MERGED_TTL_MS);
    this.closedTtlMs = Math.max(this.ttlMs, deps.closedCacheTtlMs ?? DEFAULT_CLOSED_TTL_MS);
    this.staleTtlMs = Math.max(0, deps.staleTtlMs ?? DEFAULT_STALE_TTL_MS);
    this.maxCacheEntries = Math.max(
      1,
      Math.floor(deps.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES),
    );
    this.forbiddenBackoffTtlMs = Math.max(
      0,
      deps.forbiddenCacheTtlMs ?? DEFAULT_FORBIDDEN_BACKOFF_TTL_MS,
    );
    this.forbiddenMaxBackoffTtlMs =
      this.forbiddenBackoffTtlMs <= 0
        ? 0
        : Math.max(
            this.forbiddenBackoffTtlMs,
            deps.forbiddenMaxBackoffTtlMs ?? DEFAULT_FORBIDDEN_MAX_BACKOFF_TTL_MS,
          );
    this.rateLimitBackoffTtlMs =
      deps.rateLimitBackoffTtlMs !== undefined
        ? Math.max(0, deps.rateLimitBackoffTtlMs)
        : this.forbiddenBackoffTtlMs <= 0
          ? 0
          : Math.min(this.forbiddenBackoffTtlMs, DEFAULT_RATE_LIMIT_BACKOFF_TTL_MS);
    this.rateLimitMaxBackoffTtlMs =
      this.rateLimitBackoffTtlMs <= 0
        ? 0
        : Math.max(
            this.rateLimitBackoffTtlMs,
            deps.rateLimitMaxBackoffTtlMs ?? DEFAULT_RATE_LIMIT_MAX_BACKOFF_TTL_MS,
          );
    this.now = deps.now ?? Date.now;
  }

  private touchCache(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private putCache(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxCacheEntries) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, entry);
  }

  private baseTtlForResult(result: PrStatusResult): number {
    if (!result.ok) return this.ttlMs;
    if (result.status === 'merged') return this.mergedTtlMs;
    if (result.status === 'closed') return this.closedTtlMs;
    return this.ttlMs;
  }

  private recordSuccessSeq(key: string): void {
    this.lastSuccessSeq.delete(key);
    while (this.lastSuccessSeq.size >= this.maxCacheEntries) {
      this.lastSuccessSeq.delete(this.lastSuccessSeq.keys().next().value!);
    }
    this.lastSuccessSeq.set(key, ++this.mutationSeq);
  }

  private isStaleWrite(
    key: string,
    q: PrStatusQuery,
    startedSeq: number,
    kind?: ForbiddenBackoffKind,
  ): boolean {
    if (startedSeq < (this.lastSuccessSeq.get(key) ?? 0)) return true;
    if (kind === 'rate-limit') return false;
    if (q.provider === 'gitlab') return startedSeq < this.gitlabAuthResetSeq;
    return startedSeq < this.githubAuthResetSeq;
  }

  isPermissionOrSsoBackedOff(q: PrStatusQuery): boolean {
    const entry = this.forbiddenBackoff.get(prStatusKey(q));
    return (
      entry !== undefined &&
      entry.until > this.now() &&
      (entry.kind === 'permission' || entry.kind === 'sso')
    );
  }

  private activeForbiddenBackoffReason(
    key: string,
    now: number,
    bypassManualBackoff = false,
  ): 'fetch-failed' | 'gh-sso-required' | null {
    const entry = this.forbiddenBackoff.get(key);
    if (entry === undefined || entry.until <= now) return null;
    if (bypassManualBackoff) return entry.serverUntil > now ? entry.reason : null;
    return entry.reason;
  }

  private recordForbiddenBackoff(
    key: string,
    q: PrStatusQuery,
    now: number,
    info: BackoffSignal,
    startedSeq: number,
  ): void {
    if (this.isStaleWrite(key, q, startedSeq, info.kind)) return;
    const prev = this.forbiddenBackoff.get(key);
    const sameStreak = prev !== undefined && prev.kind === info.kind;
    const staleConcurrent = prev !== undefined && startedSeq < prev.recordedSeq;
    const attempts = staleConcurrent
      ? sameStreak
        ? prev.attempts
        : 1
      : sameStreak
        ? prev.attempts + 1
        : 1;
    const baseMs =
      info.kind === 'rate-limit' ? this.rateLimitBackoffTtlMs : this.forbiddenBackoffTtlMs;
    const maxMs =
      info.kind === 'rate-limit' ? this.rateLimitMaxBackoffTtlMs : this.forbiddenMaxBackoffTtlMs;
    const expMs = baseMs > 0 ? Math.min(maxMs, baseMs * 2 ** Math.min(attempts - 1, 10)) : 0;
    const serverDelayMs =
      info.retryAfterMs !== undefined && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0
        ? Math.min(MAX_SERVER_RETRY_AFTER_MS, info.retryAfterMs)
        : 0;
    const delayMs = Math.max(expMs, serverDelayMs);
    const candidateUntil = delayMs > 0 ? now + delayMs : 0;
    const candidateServerUntil = serverDelayMs > 0 ? now + serverDelayMs : 0;
    if (staleConcurrent && prev.until > now) {
      if (sameStreak) {
        const nextUntil = Math.max(prev.until, candidateUntil);
        const nextServerUntil = Math.max(prev.serverUntil, candidateServerUntil);
        if (nextUntil > prev.until || nextServerUntil > prev.serverUntil) {
          this.forbiddenBackoff.set(key, {
            ...prev,
            until: nextUntil,
            serverUntil: nextServerUntil,
          });
        }
      }
      return;
    }
    const prevActiveUntil = sameStreak && prev.until > now ? prev.until : 0;
    const prevActiveServerUntil = sameStreak && prev.serverUntil > now ? prev.serverUntil : 0;
    const nextUntil = Math.max(prevActiveUntil, candidateUntil);
    const nextServerUntil = Math.max(prevActiveServerUntil, candidateServerUntil);
    if (nextUntil > now) {
      this.forbiddenBackoff.delete(key);
      while (this.forbiddenBackoff.size >= MAX_FORBIDDEN_BACKOFF_ENTRIES) {
        this.forbiddenBackoff.delete(this.forbiddenBackoff.keys().next().value!);
      }
      this.forbiddenBackoff.set(key, {
        until: nextUntil,
        serverUntil: nextServerUntil,
        reason: info.reason,
        kind: info.kind,
        attempts,
        status: info.status,
        recordedSeq: ++this.mutationSeq,
      });
    }
    if (info.kind === 'sso') return;
    const repeatedSameFailure = sameStreak && prev.status === info.status;
    if (!repeatedSameFailure) {
      log.warn('fetch pr status failed', {
        key: `${q.owner}/${q.repo}#${q.prNumber}`,
        status: info.status,
        ...(info.code ? { code: info.code } : {}),
        ...(info.credentialSource ? { credentialSource: info.credentialSource } : {}),
        backoffKind: info.kind,
        backoffMs: Math.max(0, nextUntil - now),
      });
    } else {
      log.debug('fetch pr status backoff extended', {
        key: `${q.owner}/${q.repo}#${q.prNumber}`,
        status: info.status,
        ...(info.code ? { code: info.code } : {}),
        backoffKind: info.kind,
        attempt: attempts,
        backoffMs: Math.max(0, nextUntil - now),
      });
    }
  }

  async getStatuses(
    queries: PrStatusQuery[],
    opts: {
      remote?: boolean;
      waitForFresh?: boolean;
      refresh?: boolean;
      respectBackoff?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<PrStatusResult[]> {
    const scope = (await this.deps.scope?.()) ?? '';
    opts.signal?.throwIfAborted();
    if (scope !== this.scope) {
      this.invalidate();
      this.scope = scope;
    }
    const generation = this.generation;
    const bounded = queries.slice(0, MAX_BATCH);
    const now = this.now();
    const waitForFresh = opts.waitForFresh ?? false;
    const refresh = opts.refresh ?? false;
    const bypassBackoff = refresh && !(opts.respectBackoff ?? false);

    const planned: Array<
      | { kind: 'hit'; result: PrStatusResult }
      | { kind: 'stale'; key: string; q: PrStatusQuery; result: PrStatusResult }
      | { kind: 'fetch'; key: string; q: PrStatusQuery }
    > = [];
    const githubSyncMisses = new Map<string, PrStatusQuery>();
    const githubStaleRevalidates = new Map<string, PrStatusQuery>();

    for (const q of bounded) {
      const key = prStatusKey(q);
      const cached = this.cache.get(key);
      const expiresAt = cached ? this.computeExpiresAt(q, cached) : undefined;
      if (!refresh && cached && expiresAt! > now) {
        this.touchCache(key, cached);
        planned.push({ kind: 'hit', result: cached.result });
        continue;
      }
      const backoffReason = this.activeForbiddenBackoffReason(key, now, bypassBackoff);
      if (backoffReason) {
        if (!refresh && cached && cached.staleUntil > now) {
          this.touchCache(key, cached);
          planned.push({ kind: 'hit', result: cached.result });
        } else {
          planned.push({
            kind: 'hit',
            result: { ok: false, ...prStatusQuery(q), reason: backoffReason },
          });
        }
        continue;
      }
      if (!refresh && !waitForFresh && cached && cached.staleUntil > now) {
        this.touchCache(key, cached);
        planned.push({ kind: 'stale', key, q, result: cached.result });
        if (
          q.provider !== 'gitlab' &&
          !this.pending(key) &&
          !githubStaleRevalidates.has(key)
        ) {
          githubStaleRevalidates.set(key, q);
        }
        continue;
      }
      planned.push({ kind: 'fetch', key, q });
      if (q.provider !== 'gitlab' && !this.pending(key) && !githubSyncMisses.has(key)) {
        githubSyncMisses.set(key, q);
      }
    }

    if (this.deps.fetchPrBatch) {
      if (githubSyncMisses.size >= 2) {
        this.revalidateGithubBatch(
          Array.from(githubSyncMisses.entries(), ([key, q]) => ({ key, q })),
        );
      }
      if (githubStaleRevalidates.size >= 2) {
        const bgBatch = Array.from(githubStaleRevalidates.entries())
          .filter(([key]) => !this.pending(key))
          .map(([key, q]) => ({ key, q }));
        if (bgBatch.length >= 2) {
          this.revalidateGithubBatch(bgBatch);
        }
      }
    }

    const results = await Promise.all(
      planned.map((item) => {
        if (item.kind === 'hit') return Promise.resolve(item.result);
        if (item.kind === 'stale') {
          void this.revalidate(item.key, item.q).catch(() => undefined);
          return Promise.resolve(item.result);
        }
        return this.revalidate(item.key, item.q, opts.signal);
      }),
    );
    if (generation !== this.generation || scope !== ((await this.deps.scope?.()) ?? ''))
      return bounded.map((q) => ({ ...q, ok: false, reason: 'no-token' }));
    return opts.remote ? results.map((r) => this.maskRemoteResult(r)) : results;
  }

  async getCachedOrWarmStatuses(
    queries: PrStatusQuery[],
    opts: { remote?: boolean } = {},
  ): Promise<CachedOrWarmPrStatus[]> {
    const scope = (await this.deps.scope?.()) ?? '';
    if (scope !== this.scope) {
      this.invalidate();
      this.scope = scope;
    }
    const generation = this.generation;
    const bounded = queries.slice(0, MAX_BATCH);
    const now = this.now();
    const mask = (result: PrStatusResult) => (opts.remote ? this.maskRemoteResult(result) : result);

    const githubColdOrStale = new Map<string, PrStatusQuery>();
    const entries = bounded.map((q) => {
      const key = prStatusKey(q);
      const cached = this.cache.get(key);
      const expiresAt = cached ? this.computeExpiresAt(q, cached) : undefined;
      if (cached && expiresAt! > now) {
        this.touchCache(key, cached);
        return { kind: 'fresh' as const, q, key, status: mask(cached.result) };
      }
      const previous = cached && cached.staleUntil > now ? cached.result : undefined;
      if (previous && cached) this.touchCache(key, cached);
      const backoffReason = this.activeForbiddenBackoffReason(key, now);
      if (backoffReason) {
        return {
          kind: 'fresh' as const,
          q,
          key,
          status: mask(previous ?? { ok: false, ...prStatusQuery(q), reason: backoffReason }),
        };
      }
      if (q.provider !== 'gitlab' && !this.pending(key) && !githubColdOrStale.has(key)) {
        githubColdOrStale.set(key, q);
      }
      return { kind: 'warm' as const, q, key, previous };
    });

    if (this.deps.fetchPrBatch && githubColdOrStale.size >= 2) {
      this.revalidateGithubBatch(
        Array.from(githubColdOrStale.entries(), ([key, q]) => ({ key, q })),
      );
    }

    return entries.map((entry) => {
      if (entry.kind === 'fresh') return { status: entry.status };
      const { key, q, previous } = entry;
      const warmed = this.revalidate(key, q)
        .then(async (fresh) => {
          if (
            generation !== this.generation ||
            (this.deps.scope && (await this.deps.scope().catch(() => null)) !== scope)
          ) {
            return {
              result: { ok: false as const, ...prStatusQuery(q), reason: 'no-token' as const },
              changed: false,
            };
          }
          const masked = mask(fresh);
          const changed = previous ? prStatusVisuallyChanged(previous, fresh) : fresh.ok;
          return { result: masked, changed };
        })
        .catch(() => ({
          result: { ok: false as const, ...prStatusQuery(q), reason: 'fetch-failed' as const },
          changed: false,
        }));
      return previous ? { status: mask(previous), warmed } : { warmed };
    });
  }

  async cachedStatuses(queries: readonly PrStatusQuery[]): Promise<(PrStatusResult | undefined)[]> {
    const scope = (await this.deps.scope?.()) ?? '';
    if (scope !== this.scope) return queries.map(() => undefined);
    return queries.map((q) => {
      const key = prStatusKey(q);
      const entry = this.cache.get(key);
      if (entry) this.touchCache(key, entry);
      return entry?.result;
    });
  }

  private maskRemoteResult(r: PrStatusResult): PrStatusResult {
    if (r.ok) return r;
    const reason =
      r.reason === 'gh-missing' ||
      r.reason === 'gh-not-logged-in' ||
      r.reason === 'gh-sso-required' ||
      r.reason === 'glab-missing' ||
      r.reason === 'glab-not-logged-in'
        ? 'no-token'
        : r.reason;
    if (reason === r.reason && r.authExpired === undefined) return r;
    return {
      ok: false,
      ...prStatusQuery(r),
      reason,
    };
  }

  private computeExpiresAt(q: PrStatusQuery, cached: CacheEntry): number {
    const baseTtl = cached.expiresAt - cached.fetchedAt;
    const eventTtl = cached.result.ok ? this.deps.eventCacheTtlMs?.(q) : undefined;
    const adaptiveTtl = cached.result.ok
      ? this.deps.adaptiveCacheTtlMs?.(q, this.scope)
      : undefined;
    const effectiveTtl = Math.max(baseTtl, eventTtl ?? 0, adaptiveTtl ?? 0);
    return cached.fetchedAt + effectiveTtl;
  }

  private buildOkResult(q: PrStatusQuery, remote: PrRemoteState): PrStatusResult {
    return {
      ok: true,
      ...prStatusQuery(q),
      status: mapRemoteToStatus(remote),
      title: remote.title,
      htmlUrl: remote.html_url,
      branch: remote.branch,
      unresolvedCount: remote.unresolved_count ?? null,
      commentCount: remote.comment_count ?? null,
      checks: remote.checks ?? null,
      mergeState: remote.merge_state ?? null,
      conflicts:
        remote.conflicts ??
        (typeof remote.metadata?.mergeable === 'boolean' ? !remote.metadata.mergeable : null),
      reviewDecision: remote.review_decision ?? null,
      headSha: remote.head_sha,
      baseBranch: remote.base_branch,
      observedAt: this.now(),
      revision: randomUUID(),
      metadata: remote.metadata,
    };
  }

  private mapFetchError(
    q: PrStatusQuery,
    err: unknown,
    credentialSource?: string,
  ): FetchErrorOutcome {
    const base = prStatusQuery(q);
    const gitlab = q.provider === 'gitlab';
    const status = (err as { status?: unknown })?.status;
    if (status === 401) {
      return {
        result: {
          ok: false,
          ...base,
          reason: gitlab ? 'glab-not-logged-in' : 'gh-not-logged-in',
          ...(gitlab ? { authExpired: true } : {}),
        },
        authSideEffect: gitlab ? 'gitlab-401' : 'github-auth',
      };
    }
    if (status === 404) return { result: { ok: false, ...base, reason: 'not-found' } };
    const code = (err as { code?: unknown })?.code;
    const rateLimited = (err as { rateLimited?: unknown })?.rateLimited === true;
    const rawRetryAfterMs = (err as { retryAfterMs?: unknown })?.retryAfterMs;
    const retryAfterMs =
      typeof rawRetryAfterMs === 'number' && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0
        ? rawRetryAfterMs
        : undefined;
    if (!gitlab && code === 'GITHUB_SAML_SSO_REQUIRED') {
      return {
        result: { ok: false, ...base, reason: 'gh-sso-required' },
        authSideEffect: 'github-auth',
        backoff: {
          kind: 'sso',
          reason: 'gh-sso-required',
          status: 403,
          code: 'GITHUB_SAML_SSO_REQUIRED',
          credentialSource,
        },
      };
    }
    if (
      status === 429 ||
      code === 'GITHUB_RATE_LIMITED' ||
      (status === 403 && (rateLimited || retryAfterMs !== undefined))
    ) {
      return {
        result: { ok: false, ...base, reason: 'fetch-failed' },
        backoff: {
          kind: 'rate-limit',
          reason: 'fetch-failed',
          status: typeof status === 'number' ? status : undefined,
          code: typeof code === 'string' ? code : undefined,
          credentialSource,
          retryAfterMs,
        },
      };
    }
    if (status === 403) {
      return {
        result: { ok: false, ...base, reason: 'fetch-failed' },
        backoff: {
          kind: 'permission',
          reason: 'fetch-failed',
          status: 403,
          code: typeof code === 'string' ? code : undefined,
          credentialSource,
        },
      };
    }
    return {
      result: { ok: false, ...base, reason: 'fetch-failed' },
      warnLog: {
        status: typeof status === 'number' ? status : undefined,
        ...(typeof code === 'string' ? { code } : {}),
        ...(credentialSource ? { credentialSource } : {}),
      },
    };
  }

  private applyAuthSideEffect(
    key: string,
    q: PrStatusQuery,
    authSideEffect: FetchErrorOutcome['authSideEffect'],
    startedSeq: number,
  ): void {
    if (!authSideEffect || this.isStaleWrite(key, q, startedSeq)) return;
    if (authSideEffect === 'github-auth') {
      this.hasGithubAuthFailure = true;
      this.deps.invalidateGithubTokenCache?.();
    } else if (authSideEffect === 'gitlab-401') {
      this.hasGitlabAuthFailure = true;
      this.deps.rejectGitlabToken?.(q.host!);
    }
  }

  private emitWarnLog(
    key: string,
    q: PrStatusQuery,
    warnLog: FetchErrorOutcome['warnLog'],
    startedSeq: number,
  ): void {
    if (!warnLog || this.isStaleWrite(key, q, startedSeq)) return;
    log.warn('fetch pr status failed', {
      key: `${q.owner}/${q.repo}#${q.prNumber}`,
      status: warnLog.status,
      ...(warnLog.code ? { code: warnLog.code } : {}),
      ...(warnLog.credentialSource ? { credentialSource: warnLog.credentialSource } : {}),
    });
  }

  private commitCachedResult(
    key: string,
    q: PrStatusQuery,
    result: PrStatusResult,
    startedSeq: number,
  ): void {
    if (this.isStaleWrite(key, q, startedSeq)) return;
    if (result.ok) {
      this.recordSuccessSeq(key);
      const priorBackoff = this.forbiddenBackoff.get(key);
      if (priorBackoff) {
        this.forbiddenBackoff.delete(key);
        if (priorBackoff.kind !== 'sso') {
          log.info('fetch pr status recovered', {
            key: `${q.owner}/${q.repo}#${q.prNumber}`,
            previousKind: priorBackoff.kind,
            attempts: priorBackoff.attempts,
          });
        }
      }
    } else {
      this.forbiddenBackoff.delete(key);
    }
    const fetchedAt = this.now();
    const baseTtl = this.baseTtlForResult(result);
    this.putCache(key, {
      result,
      fetchedAt,
      expiresAt: fetchedAt + baseTtl,
      staleUntil: fetchedAt + baseTtl + this.staleTtlMs,
    });
    this.notifyObserved(q, result);
  }

  private notifyObserved(q: PrStatusQuery, result: PrStatusResult): void {
    try {
      this.deps.onObserved?.(q, result);
    } catch {
    }
  }

  private revalidateGithubBatch(items: ReadonlyArray<{ key: string; q: PrStatusQuery }>): void {
    const fetchPrBatch = this.deps.fetchPrBatch;
    if (!fetchPrBatch || items.length === 0) return;

    const generation = this.generation;
    const startedSeq = this.mutationSeq;
    const expectedScope = this.scope;
    const shared = new SharedRead();
    const signal = shared.signal;
    const resolvers = new Map<string, (result: PrStatusResult) => void>();
    const promises = new Map<string, Promise<PrStatusResult>>();

    for (const { key } of items) {
      let resolve!: (result: PrStatusResult) => void;
      const promise = new Promise<PrStatusResult>((r) => {
        resolve = r;
      });
      resolvers.set(key, resolve);
      promises.set(key, promise);
      this.inFlight.set(key, { shared, task: promise });
    }

    let settled = false;
    const resolveAll = (results: PrStatusResult[]) => {
      if (settled) return;
      settled = true;
      for (let i = 0; i < items.length; i += 1) {
        const { key } = items[i]!;
        if (this.inFlight.get(key)?.task === promises.get(key)) {
          this.inFlight.delete(key);
        }
        resolvers.get(key)?.(results[i]!);
      }
    };

    void (async () => {
      try {
        let read: Awaited<ReturnType<PrStatusServiceDeps['readToken']>>;
        try {
          read = await this.deps.readToken();
        } catch {
          resolveAll(
            items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason: 'no-token' })),
          );
          return;
        }
        signal.throwIfAborted();
        if (!read.ok) {
          if (
            generation === this.generation &&
            startedSeq >= this.githubAuthResetSeq &&
            (read.reason === 'gh-missing' || read.reason === 'gh-not-logged-in')
          ) {
            this.hasGithubAuthFailure = true;
          }
          const reason =
            read.reason === 'gh-timeout' || read.reason === 'gh-exec-failed'
              ? 'no-token'
              : read.reason;
          resolveAll(items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason })));
          return;
        }

        let mapped: FetchErrorOutcome[];
        try {
          const batchResults = await fetchPrBatch(
            read.token,
            items.map((item) => item.q),
            signal,
          );
          signal.throwIfAborted();
          mapped = items.map(({ q }, idx) => {
            const item = batchResults[idx];
            if (!item)
              return { result: { ok: false, ...prStatusQuery(q), reason: 'fetch-failed' } };
            return item.ok
              ? { result: this.buildOkResult(q, item.remote) }
              : this.mapFetchError(q, item.error, read.source);
          });
        } catch (err) {
          signal.throwIfAborted();
          mapped = items.map(({ q }) => this.mapFetchError(q, err, read.source));
        }

        const hasStatefulOutcome = mapped.some(
          ({ result, backoff, authSideEffect }) =>
            result.ok ||
            result.reason === 'not-found' ||
            backoff !== undefined ||
            authSideEffect !== undefined,
        );
        if (!signal.aborted && generation === this.generation) {
          if (hasStatefulOutcome && this.deps.scope) {
            let currentScope: string | null = null;
            try {
              currentScope = await this.deps.scope();
            } catch {
              currentScope = null;
            }
            if (generation !== this.generation || currentScope !== expectedScope) {
              if (generation === this.generation) this.invalidate();
              resolveAll(
                items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason: 'no-token' })),
              );
              return;
            }
          }
          signal.throwIfAborted();
          const fetchedAt = this.now();
          for (let i = 0; i < items.length; i += 1) {
            const outcome = mapped[i]!;
            const { result, backoff, authSideEffect, warnLog } = outcome;
            this.applyAuthSideEffect(items[i]!.key, items[i]!.q, authSideEffect, startedSeq);
            if (backoff) {
              this.recordForbiddenBackoff(items[i]!.key, items[i]!.q, fetchedAt, backoff, startedSeq);
            } else if (result.ok || result.reason === 'not-found') {
              this.commitCachedResult(items[i]!.key, items[i]!.q, result, startedSeq);
            } else if (warnLog) {
              this.emitWarnLog(items[i]!.key, items[i]!.q, warnLog, startedSeq);
            }
          }
        }
        resolveAll(mapped.map((m) => m.result));
      } catch (err) {
        resolveAll(items.map(({ key, q }) => {
          if (signal.aborted) return { ok: false, ...prStatusQuery(q), reason: 'fetch-failed' };
          const outcome = this.mapFetchError(q, err);
          if (generation === this.generation) {
            this.applyAuthSideEffect(key, q, outcome.authSideEffect, startedSeq);
            this.emitWarnLog(key, q, outcome.warnLog, startedSeq);
          }
          return outcome.result;
        }));
      }
    })();
  }

  private pending(key: string) {
    const entry = this.inFlight.get(key);
    return entry?.shared.signal.aborted ? undefined : entry;
  }

  private revalidate(key: string, q: PrStatusQuery, callerSignal?: AbortSignal): Promise<PrStatusResult> {
    const inflight = this.pending(key);
    if (inflight) return inflight.shared.wait(inflight.task, callerSignal);

    const generation = this.generation;
    const startedSeq = this.mutationSeq;
    const expectedScope = this.scope;
    const shared = new SharedRead();
    const signal = shared.signal;
    const task = this.fetchOne(q, signal, generation, startedSeq)
      .then(async ({ result, backoff, authSideEffect, warnLog }) => {
        const gitlabAuthFailure = q.provider === 'gitlab' && !result.ok && result.authExpired === true;
        const hasStatefulOutcome =
          result.ok ||
          result.reason === 'not-found' ||
          backoff !== undefined ||
          gitlabAuthFailure ||
          authSideEffect !== undefined;
        if (!signal.aborted && generation === this.generation) {
          if (hasStatefulOutcome && this.deps.scope) {
            let currentScope: string | null = null;
            try {
              currentScope = await this.deps.scope();
            } catch {
              currentScope = null;
            }
            if (generation !== this.generation || currentScope !== expectedScope) {
              if (generation === this.generation) this.invalidate();
              return {
                ok: false,
                ...prStatusQuery(q),
                reason: 'no-token',
              } satisfies PrStatusResult;
            }
          }
          signal.throwIfAborted();
          this.applyAuthSideEffect(key, q, authSideEffect, startedSeq);
          if (backoff) {
            this.recordForbiddenBackoff(key, q, this.now(), backoff, startedSeq);
            return result;
          }
          if (gitlabAuthFailure) {
            if (!this.isStaleWrite(key, q, startedSeq)) {
              this.forbiddenBackoff.delete(key);
              this.cache.delete(key);
              this.notifyObserved(q, result);
            }
          } else if (result.ok || result.reason === 'not-found') {
            this.commitCachedResult(key, q, result, startedSeq);
          } else if (warnLog) {
            this.emitWarnLog(key, q, warnLog, startedSeq);
          }
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(key)?.task === task) this.inFlight.delete(key);
      });
    this.inFlight.set(key, { shared, task });
    return shared.wait(task, callerSignal);
  }

  private async fetchOne(
    q: PrStatusQuery,
    signal: AbortSignal,
    generation: number,
    startedSeq: number,
  ): Promise<FetchErrorOutcome> {
    const base = prStatusQuery(q);
    const gitlab = q.provider === 'gitlab';
    let read:
      | (GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' })
      | GlabTokenResult;
    try {
      read = gitlab
        ? ((await this.deps.readGitlabToken?.(q.host ?? '')) ?? { ok: false, reason: 'no-token' })
        : await this.deps.readToken();
    } catch {
      return { result: { ok: false, ...base, reason: 'no-token' } };
    }
    signal.throwIfAborted();
    if (!read.ok) {
      if (
        !gitlab &&
        generation === this.generation &&
        startedSeq >= this.githubAuthResetSeq &&
        (read.reason === 'gh-missing' || read.reason === 'gh-not-logged-in')
      ) {
        this.hasGithubAuthFailure = true;
      }
      if (
        gitlab &&
        generation === this.generation &&
        startedSeq >= this.gitlabAuthResetSeq &&
        (read.reason === 'glab-missing' ||
          read.reason === 'glab-not-logged-in' ||
          ('authExpired' in read && read.authExpired === true))
      ) {
        this.hasGitlabAuthFailure = true;
      }
      return {
        result: {
          ok: false,
          ...base,
          reason:
            read.reason === 'gh-timeout' || read.reason === 'gh-exec-failed'
              ? 'no-token'
              : read.reason,
          ...('authExpired' in read && read.authExpired ? { authExpired: true } : {}),
        },
      };
    }
    const token = read.token;
    const credentialSource = !gitlab && 'source' in read ? read.source : undefined;

    try {
      const fetchPr = gitlab ? this.deps.fetchGitlab : this.deps.fetchPr;
      if (!fetchPr) return { result: { ok: false, ...base, reason: 'unsupported' } };
      const remote = gitlab && 'authHeader' in read
        ? await fetchPr(token, q, signal, read.authHeader)
        : await fetchPr(token, q, signal);
      signal.throwIfAborted();
      return { result: this.buildOkResult(q, remote) };
    } catch (err) {
      signal.throwIfAborted();
      return this.mapFetchError(q, err, credentialSource);
    }
  }
}
