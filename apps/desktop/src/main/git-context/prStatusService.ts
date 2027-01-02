import { randomUUID } from 'node:crypto';
import { createLogger } from '../logger.js';
import { SharedRead } from './sharedRead.js';
import type { GhCliTokenReadResult } from './ghCliTokenSource.js';
import type { RepoAccountRecovery } from './repoAccountResolver.js';
import {
  prStatusQuery,
  prStatusKey,
  type PrIdentity,
  type PrStatusFailureReason,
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
  readToken: (
    q: PrStatusQuery,
  ) => Promise<GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' }>;
  recoverToken: (
    q: PrStatusQuery,
    failedToken: string,
    signal?: AbortSignal,
  ) => Promise<RepoAccountRecovery>;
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
  eventCacheTtlMs?: (query: PrStatusQuery) => number | undefined;
  adaptiveCacheTtlMs?: (query: PrStatusQuery, scope: string) => number | undefined;
  staleTtlMs?: number;
  now?: () => number;
  scope?: () => Promise<string>;
  onInvalidated?: () => void;
  onObserved?: (query: PrStatusQuery, result: PrStatusResult) => void;
}

class RecoveryInconclusiveError extends Error {}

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

const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CLOSED_TTL_MS = 30 * 60_000;
const DEFAULT_STALE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_FORBIDDEN_BACKOFF_TTL_MS = 30_000;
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
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly forbiddenBackoffUntil = new Map<
    string,
    { until: number; reason: 'fetch-failed' | 'gh-sso-required' }
  >();
  private readonly inFlight = new Map<string, { shared: SharedRead; task: Promise<PrStatusResult> }>();
  private hasGithubAuthFailure = false;
  private generation = 0;
  private scope = '';

  invalidate(): void {
    this.generation += 1;
    this.deps.onInvalidated?.();
    this.cache.clear();
    this.forbiddenBackoffUntil.clear();
    this.inFlight.clear();
    this.hasGithubAuthFailure = false;
  }

  invalidateGithubAuthFailures(): void {
    const hasGithubBackoff = [...this.forbiddenBackoffUntil.keys()].some((k) => k.startsWith('github:'));
    if (!this.hasGithubAuthFailure && !hasGithubBackoff) return;
    this.hasGithubAuthFailure = false;
    for (const key of [...this.forbiddenBackoffUntil.keys()]) {
      if (key.startsWith('github:')) this.forbiddenBackoffUntil.delete(key);
    }
    this.deps.invalidateGithubTokenCache?.();
  }

  invalidateGitlabAuthFailures(): void {
    this.deps.invalidateGitlabTokenFailures?.();
    for (const [key, { result }] of this.cache) {
      if (
        result.provider === 'gitlab' &&
        !result.ok &&
        (result.authExpired === true ||
          result.reason === 'glab-missing' ||
          result.reason === 'glab-not-logged-in')
      ) {
        this.cache.delete(key);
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

  private activeForbiddenBackoffReason(
    key: string,
    now: number,
  ): 'fetch-failed' | 'gh-sso-required' | null {
    const entry = this.forbiddenBackoffUntil.get(key);
    if (entry === undefined) return null;
    if (entry.until > now) return entry.reason;
    this.forbiddenBackoffUntil.delete(key);
    return null;
  }

  private recordForbiddenBackoff(
    key: string,
    now: number,
    reason: 'fetch-failed' | 'gh-sso-required' = 'fetch-failed',
  ): void {
    if (this.forbiddenBackoffTtlMs <= 0) return;
    if (this.forbiddenBackoffUntil.size >= 200 && !this.forbiddenBackoffUntil.has(key)) {
      this.forbiddenBackoffUntil.delete(this.forbiddenBackoffUntil.keys().next().value!);
    }
    this.forbiddenBackoffUntil.set(key, { until: now + this.forbiddenBackoffTtlMs, reason });
  }

  async getStatuses(
    queries: PrStatusQuery[],
    opts: { remote?: boolean; waitForFresh?: boolean; refresh?: boolean; signal?: AbortSignal } = {},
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
      const backoffReason = !refresh ? this.activeForbiddenBackoffReason(key, now) : null;
      if (backoffReason) {
        if (cached && cached.staleUntil > now) {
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
  ): { result: PrStatusResult; forbiddenBackoff?: boolean } {
    const base = prStatusQuery(q);
    const gitlab = q.provider === 'gitlab';
    const status = (err as { status?: unknown })?.status;
    if (status === 401) {
      if (gitlab) this.deps.rejectGitlabToken?.(q.host!);
      else {
        this.hasGithubAuthFailure = true;
        this.deps.invalidateGithubTokenCache?.();
      }
      return {
        result: {
          ok: false,
          ...base,
          reason: gitlab ? 'glab-not-logged-in' : 'gh-not-logged-in',
          ...(gitlab ? { authExpired: true } : {}),
        },
      };
    }
    if (status === 404) return { result: { ok: false, ...base, reason: 'not-found' } };
    const code = (err as { code?: unknown })?.code;
    if (err instanceof RecoveryInconclusiveError) {
      return { result: { ok: false, ...base, reason: 'fetch-failed' } };
    }
    if (code === 'GITHUB_AUTH_CHANGED') return { result: { ok: false, ...base, reason: 'fetch-failed' } };
    if (!gitlab && code === 'GITHUB_SAML_SSO_REQUIRED') {
      this.hasGithubAuthFailure = true;
      this.deps.invalidateGithubTokenCache?.();
      return {
        result: { ok: false, ...base, reason: 'gh-sso-required' },
        forbiddenBackoff: true,
      };
    }
    if (!gitlab && status === 403) this.hasGithubAuthFailure = true;
    log.warn('fetch pr status failed', {
      key: `${q.owner}/${q.repo}#${q.prNumber}`,
      status: typeof status === 'number' ? status : undefined,
      ...(typeof code === 'string' ? { code } : {}),
      ...(credentialSource ? { credentialSource } : {}),
    });
    return {
      result: { ok: false, ...base, reason: 'fetch-failed' },
      forbiddenBackoff: status === 403 || code === 'GITHUB_RATE_LIMITED',
    };
  }

  private commitCachedResult(key: string, q: PrStatusQuery, result: PrStatusResult): void {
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
        const repoKey = (q: PrStatusQuery) =>
          `${q.host ?? 'github.com'}/${q.owner}/${q.repo}`.toLowerCase();
        const reads = new Map<string, Awaited<ReturnType<PrStatusServiceDeps['readToken']>>>();
        try {
          const byRepo = new Map<string, PrStatusQuery>();
          for (const { q } of items) {
            const key = repoKey(q);
            if (!byRepo.has(key)) byRepo.set(key, q);
          }
          await Promise.all([...byRepo].map(async ([key, q]) => {
            try {
              reads.set(key, await this.deps.readToken(q));
            } catch {
              reads.set(key, { ok: false, reason: 'gh-exec-failed' });
            }
          }));
        } catch {
          resolveAll(
            items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason: 'no-token' })),
          );
          return;
        }
        if (generation !== this.generation) {
          resolveAll(items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason: 'no-token' })));
          return;
        }
        signal.throwIfAborted();
        const byToken = new Map<string, number[]>();
        const unreadable = new Map<number, PrStatusFailureReason>();
        items.forEach(({ q }, idx) => {
          const read = reads.get(repoKey(q))!;
          if (!read.ok) {
            if (read.reason === 'gh-missing' || read.reason === 'gh-not-logged-in') {
              this.hasGithubAuthFailure = true;
            }
            unreadable.set(idx, read.reason === 'gh-timeout' || read.reason === 'gh-exec-failed'
              ? 'no-token'
              : read.reason);
            return;
          }
          const group = byToken.get(read.token) ?? [];
          group.push(idx);
          byToken.set(read.token, group);
        });
        if (byToken.size === 0) {
          resolveAll(items.map(({ q }, idx) => ({
            ok: false, ...prStatusQuery(q), reason: unreadable.get(idx) ?? 'no-token',
          })));
          return;
        }
        const readSource = (q: PrStatusQuery) => reads.get(repoKey(q))!.source;
        const mapped: Array<{ result: PrStatusResult; forbiddenBackoff?: boolean }> =
          new Array(items.length);
        const recoverable = new Map<string, { token: string; entries: Array<{ idx: number; error: unknown }> }>();
        const mapOne = (
          idx: number,
          item: { ok: true; remote: PrRemoteState } | { ok: false; error: unknown } | undefined,
        ) => {
          const { q } = items[idx]!;
          if (!item) {
            mapped[idx] = { result: { ok: false, ...prStatusQuery(q), reason: 'fetch-failed' } };
            return;
          }
          if (item.ok) {
            mapped[idx] = { result: this.buildOkResult(q, item.remote) };
            return;
          }
          mapped[idx] = this.mapFetchError(q, item.error, readSource(q));
        };
        await Promise.all([...byToken].map(async ([token, indexes]) => {
          try {
            const batchResults = await fetchPrBatch(token, indexes.map((idx) => items[idx]!.q), signal);
            if (signal.aborted) return;
            indexes.forEach((idx, n) => {
              const { q } = items[idx]!;
              const item = batchResults[n];
              if (
                item && !item.ok
                && (item.error as { status?: unknown } | undefined)?.status === 404
                && q.provider !== 'gitlab'
              ) {
                const key = repoKey(q);
                const group = recoverable.get(key) ?? { token, entries: [] };
                group.entries.push({ idx, error: item.error });
                recoverable.set(key, group);
                return;
              }
              mapOne(idx, item);
            });
          } catch (err) {
            if (signal.aborted) return;
            for (const idx of indexes) mapped[idx] = this.mapFetchError(items[idx]!.q, err, readSource(items[idx]!.q));
          }
        }));
        signal.throwIfAborted();
        const staleEntries = (entries: Array<{ idx: number }>) => {
          for (const { idx } of entries) {
            mapped[idx] = {
              result: { ok: false, ...prStatusQuery(items[idx]!.q), reason: 'no-token' },
            };
          }
        };
        await Promise.all([...recoverable].map(async ([, { token, entries }]) => {
          const { q } = items[entries[0]!.idx]!;
          if (generation !== this.generation) {
            staleEntries(entries);
            return;
          }
          const alt = await this.deps.recoverToken(q, token, signal).catch(() => null);
          if (signal.aborted) return;
          if (generation !== this.generation) {
            staleEntries(entries);
            return;
          }
          if (alt && !alt.ok) {
            for (const { idx } of entries) {
              mapped[idx] = {
                result: { ok: false, ...prStatusQuery(items[idx]!.q), reason: 'fetch-failed' },
              };
            }
            return;
          }
          if (!alt) {
            for (const { idx, error } of entries) {
              mapped[idx] = this.mapFetchError(items[idx]!.q, error, readSource(items[idx]!.q));
            }
            return;
          }
          try {
            const recovered = await fetchPrBatch(alt.token, entries.map(({ idx }) => items[idx]!.q), signal);
            if (signal.aborted) return;
            entries.forEach(({ idx }, n) => mapOne(idx, recovered[n]));
          } catch (err) {
            if (signal.aborted) return;
            for (const { idx } of entries) {
              mapped[idx] = this.mapFetchError(items[idx]!.q, err, readSource(items[idx]!.q));
            }
          }
        }));
        for (const [idx, reason] of unreadable) {
          mapped[idx] = { result: { ok: false, ...prStatusQuery(items[idx]!.q), reason } };
        }

        const hasCacheable = mapped.some(
          ({ result, forbiddenBackoff }) =>
            result.ok || result.reason === 'not-found' || forbiddenBackoff,
        );
        if (!signal.aborted && generation === this.generation && hasCacheable) {
          if (this.deps.scope) {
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
            const { result, forbiddenBackoff } = mapped[i]!;
            if (forbiddenBackoff) {
              this.recordForbiddenBackoff(
                items[i]!.key,
                fetchedAt,
                !result.ok && result.reason === 'gh-sso-required' ? 'gh-sso-required' : 'fetch-failed',
              );
            } else if (result.ok || result.reason === 'not-found') {
              this.forbiddenBackoffUntil.delete(items[i]!.key);
              this.commitCachedResult(items[i]!.key, items[i]!.q, result);
            }
          }
        }
        resolveAll(mapped.map((m) => m.result));
      } catch (err) {
        resolveAll(items.map(({ q }) => signal.aborted
          ? { ok: false, ...prStatusQuery(q), reason: 'fetch-failed' }
          : this.mapFetchError(q, err).result));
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
    const expectedScope = this.scope;
    const shared = new SharedRead();
    const signal = shared.signal;
    const task = this.fetchOne(q, signal, generation)
      .then(async ({ result, forbiddenBackoff }) => {
        const gitlabAuthFailure = q.provider === 'gitlab' && !result.ok && result.authExpired === true;
        if (
          !signal.aborted && generation === this.generation &&
          (result.ok || result.reason === 'not-found' || forbiddenBackoff || gitlabAuthFailure)
        ) {
          if (this.deps.scope) {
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
          if (forbiddenBackoff) {
            this.recordForbiddenBackoff(
              key,
              this.now(),
              !result.ok && result.reason === 'gh-sso-required' ? 'gh-sso-required' : 'fetch-failed',
            );
            return result;
          }
          this.forbiddenBackoffUntil.delete(key);
          if (gitlabAuthFailure) {
            this.cache.delete(key);
            this.notifyObserved(q, result);
          } else {
            this.commitCachedResult(key, q, result);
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
  ): Promise<{ result: PrStatusResult; forbiddenBackoff?: boolean }> {
    const base = prStatusQuery(q);
    const gitlab = q.provider === 'gitlab';
    let read:
      | (GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' })
      | GlabTokenResult;
    try {
      read = gitlab
        ? ((await this.deps.readGitlabToken?.(q.host ?? '')) ?? { ok: false, reason: 'no-token' })
        : await this.deps.readToken(q);
    } catch {
      return { result: { ok: false, ...base, reason: 'no-token' } };
    }
    signal.throwIfAborted();
    if (generation !== this.generation) {
      return { result: { ok: false, ...base, reason: 'no-token' } };
    }
    if (!read.ok) {
      if (!gitlab && (read.reason === 'gh-missing' || read.reason === 'gh-not-logged-in')) {
        this.hasGithubAuthFailure = true;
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
      const remote = await this.fetchRemote(
        fetchPr,
        q,
        token,
        gitlab,
        signal,
        generation,
        gitlab && 'authHeader' in read ? read.authHeader : undefined,
      );
      signal.throwIfAborted();
      return { result: this.buildOkResult(q, remote) };
    } catch (err) {
      signal.throwIfAborted();
      return this.mapFetchError(q, err, credentialSource);
    }
  }

  private async fetchRemote(
    fetchPr: (token: string, q: PrStatusQuery, signal: AbortSignal, authHeader?: GitlabAuthHeader) => Promise<PrRemoteState>,
    q: PrStatusQuery,
    token: string,
    gitlab: boolean,
    signal: AbortSignal,
    generation: number,
    authHeader?: GitlabAuthHeader,
  ): Promise<PrRemoteState> {
    try {
      return await fetchPr(token, q, signal, authHeader);
    } catch (err) {
      if (gitlab || (err as { status?: unknown })?.status !== 404) throw err;
      if (generation !== this.generation)
        throw Object.assign(new Error('PR_STATUS_STALE_GENERATION'), { code: 'GITHUB_AUTH_CHANGED' });
      const alt = await this.deps.recoverToken(q, token, signal).catch(() => null);
      signal.throwIfAborted();
      if (generation !== this.generation)
        throw Object.assign(new Error('PR_STATUS_STALE_GENERATION'), { code: 'GITHUB_AUTH_CHANGED' });
      if (alt && !alt.ok) throw new RecoveryInconclusiveError('repo account recovery was inconclusive');
      if (!alt) throw err;
      return await fetchPr(alt.token, q, signal);
    }
  }
}
