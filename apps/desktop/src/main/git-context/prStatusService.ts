/**
 * prStatusService — PR 实时状态查询(GitHub API + 短 TTL 缓存)。
 *
 * 数据流:renderer 拿到 session 的 PR 引用列表后,批量调 git-context:pr-status
 * IPC → 本服务对每条 (owner, repo, number) 查 GitHub `GET /pulls/{number}`,
 * 映射成四态:open / draft / merged / closed。
 *
 * 设计约束:
 *   - 状态是易变远端数据,**不落库**;60s TTL 内存缓存 + in-flight 去重,
 *     防止徽标重渲染打爆 API(PAT 限额 5000 req/h)。
 *   - 拿不到 GitHub token 时优雅降级:按 gh CLI 的失败原因返回
 *     'gh-missing' / 'gh-not-logged-in',renderer 据此把徽标点击变成引导动作;
 *     只显示 PR 号不显示状态点(不要拿匿名额度 60 req/h 去碰运气,很快会 403
 *     连号都查不了)。device-link 远端查询统一归为 'no-token':远端控制器不该
 *     指导被控机装 gh 或登录。
 *   - 依赖(token 读取 / PR 查询)构造时注入,单测不碰网络与 Electron。
 */

import { randomUUID } from 'node:crypto';
import { createLogger } from '../logger.js';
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
import type { GlabTokenResult } from './glabCliTokenSource';
export type { PrStatusResult, PrStatusFailureReason } from '@cindy/maker-shared';

const log = createLogger('git-context/pr-status');

/** PR 四态 + 查询失败的降级态。 */
export type PrStatusKind = 'open' | 'draft' | 'merged' | 'closed';

export type PrStatusQuery = PrIdentity;

/** Restrict remote status reads to PRs already attached to the target session. */
export function filterPrStatusQueriesForRefs(
  queries: readonly PrStatusQuery[],
  refs: readonly PrStatusQuery[],
): PrStatusQuery[] {
  const allowed = new Set(refs.map(prStatusKey));
  return queries.filter((query) => allowed.has(prStatusKey(query)));
}

/**
 * Status chips never read `metadata` (PR body, author and reviewer objects); only the
 * main-process GitHub read tools do, and they call the service directly. Dropping it from
 * the status channel keeps each answer small: over device-link it averaged ~11 KB and was
 * the second-largest result stream after agent events.
 */
export function withoutPrMetadata(result: PrStatusResult): PrStatusResult {
  if (!result.ok || result.metadata === undefined) return result;
  const { metadata: _metadata, ...rest } = result;
  return rest;
}

const MAX_BROADCAST_TRACKED = 500;

/** Content digest for main→renderer push deduplication; ignores volatile observedAt/revision and heavy metadata. */
export function prStatusBroadcastDigest(result: PrStatusResult): string {
  const stripped = withoutPrMetadata(result);
  if (!stripped.ok) return `err:${stripped.reason}`;
  const { observedAt: _observedAt, revision: _revision, ...stable } = stripped;
  return JSON.stringify(stable);
}

/** Broadcasts metadata-stripped PR status updates to local windows only when visible status content changes. */
export function createPrStatusBroadcastGate(broadcast: (status: PrStatusResult) => void): {
  observe: (query: PrStatusQuery, result: PrStatusResult) => void;
  reset: () => void;
} {
  const lastDigest = new Map<string, string>();
  return {
    observe(query, result) {
      if (!result.ok && result.reason !== 'not-found') return;
      const key = prStatusKey(query);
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

/** Compare only the fields that affect PR card rendering so unchanged background refreshes never trigger extra pushes. */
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
  /** Immediately available status (fresh or stale cache hit); undefined on a cold miss. */
  status?: PrStatusResult;
  /** Present when a background fetch is warming a cold or stale entry. */
  warmed?: Promise<{ result: PrStatusResult; changed: boolean }>;
}

/** 单条 PR 的远端原始字段(github-client GithubPullRequest 的子集 + thread 统计)。 */
export interface PrRemoteState {
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  title: string;
  html_url: string;
  /** PR 源分支名(github-client `head.ref`)。 */
  branch: string;
  /** 未解决 review thread 数;fetch 端拿不到(GraphQL 失败)时为 null。 */
  unresolved_count?: number | null;
  /** Every comment on the request, replies included; null when it cannot be counted in full. */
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
  /**
   * 读本机 gh 登录 / GitHub 凭证,拿不到时带原因(见 readGithubTokenDetailed)。
   * 带 PR 参数是因为同一台电脑可能登录多个账号:私有仓库要用看得到它的那个账号读。
   */
  readToken: (
    q: PrStatusQuery,
  ) => Promise<GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' }>;
  /**
   * 这个仓库 404 后,换一个本机能读到它的账号(failedToken 是刚被拒的那份);
   * `null` = 确定没有别的账号能读,`{ok:false,reason:'unknown'}` = 这次没查成。
   */
  recoverToken?: (
    q: PrStatusQuery,
    failedToken: string,
  ) => Promise<RepoAccountRecovery>;
  /** 查单条 PR。404 等错误直接抛(带 status 的错误对象)。 */
  invalidateGithubTokenCache?: () => void;
  readGitlabToken?: (host: string) => Promise<GlabTokenResult>;
  fetchGitlab?: (token: string, q: PrStatusQuery) => Promise<PrRemoteState>;
  rejectGitlabToken?: (host: string) => void;
  invalidateGitlabTokenFailures?: () => void;
  fetchPr: (token: string, q: PrStatusQuery) => Promise<PrRemoteState>;
  /** Optional batched GitHub fetcher used when >= 2 GitHub PRs miss cache in one call. */
  fetchPrBatch?: (
    token: string,
    queries: readonly PrStatusQuery[],
  ) => Promise<ReadonlyArray<{ ok: true; remote: PrRemoteState } | { ok: false; error: unknown }>>;
  /** 缓存 TTL,默认 60s。测试可注小值。 */
  cacheTtlMs?: number;
  /** 已合并 PR(不可逆终态)缓存 TTL,默认 24h;仅显式 refresh:true 强刷。 */
  mergedCacheTtlMs?: number;
  /** 已关闭 PR 缓存 TTL,默认 30m(Webhook reopen 事件走 refresh:true 立即刷新)。 */
  closedCacheTtlMs?: number;
  /** LRU 缓存容量上限,默认 500。 */
  maxCacheEntries?: number;
  /** 403 / rate-limit 失败短退避 TTL,默认 30s;凭证/账号变化或显式 refresh 立即穿透。 */
  forbiddenCacheTtlMs?: number;
  /** Event-covered PRs may reuse successful summaries longer; evaluated on every read. */
  eventCacheTtlMs?: (query: PrStatusQuery) => number | undefined;
  /** Adaptive low-quota TTL extension for background reads; auto-recovers once quota resets. */
  adaptiveCacheTtlMs?: (query: PrStatusQuery, scope: string) => number | undefined;
  /**
   * 过期后仍可直接回答的时长,默认 10 分钟:过期条目先原样返回,再后台向 GitHub 复核,
   * 下一次查询拿到新值。PR 状态变化以分钟计,但每次 60s 过期都让侧栏 / 手机等一次
   * ~1.2s 的 GitHub 往返(并占住远程调用名额)并不值得;超过此窗才同步等待。
   */
  staleTtlMs?: number;
  now?: () => number;
  scope?: () => Promise<string>;
  /** Every fresh, cached result (ok / not-found) as it lands; for prFollowWatch. Must not throw. */
  onInvalidated?: () => void;
  onObserved?: (query: PrStatusQuery, result: PrStatusResult) => void;
}

/** 把远端字段映射为四态。merged 优先于 closed;draft 仅在 open 时有意义。 */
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
  /** 过期后到此刻之前仍可直接回答(后台复核);之后必须同步重查。 */
  staleUntil: number;
}

const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CLOSED_TTL_MS = 30 * 60_000;
const DEFAULT_STALE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_FORBIDDEN_BACKOFF_TTL_MS = 30_000;
/** 单次批量查询上限——renderer 正常只显示前几条,防御异常调用。 */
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
  private readonly inFlight = new Map<string, Promise<PrStatusResult>>();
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
    // Auth failures are normally uncached. Keep focus invalidation scoped to them
    // without changing the generation or abandoning any in-flight request.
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

  /**
   * 批量查询(上限 MAX_BATCH,超出部分忽略)。永不抛错,失败映射为 reason。
   * opts.remote = device-link 远端发起:gh 缺失 / 未登录一律归为 no-token,
   * 不把被控机的本地环境细节交给远端 UI 去引导。
   */
  async getStatuses(
    queries: PrStatusQuery[],
    opts: { remote?: boolean; waitForFresh?: boolean; refresh?: boolean } = {},
  ): Promise<PrStatusResult[]> {
    const scope = (await this.deps.scope?.()) ?? '';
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
          !this.inFlight.has(key) &&
          !githubStaleRevalidates.has(key)
        ) {
          githubStaleRevalidates.set(key, q);
        }
        continue;
      }
      planned.push({ kind: 'fetch', key, q });
      if (q.provider !== 'gitlab' && !this.inFlight.has(key) && !githubSyncMisses.has(key)) {
        githubSyncMisses.set(key, q);
      }
    }

    // Batch >=2 GitHub cache misses (and background stale revalidations) into aliased GraphQL calls.
    if (this.deps.fetchPrBatch) {
      if (githubSyncMisses.size >= 2) {
        this.revalidateGithubBatch(
          Array.from(githubSyncMisses.entries(), ([key, q]) => ({ key, q })),
        );
      }
      if (githubStaleRevalidates.size >= 2) {
        const bgBatch = Array.from(githubStaleRevalidates.entries())
          .filter(([key]) => !this.inFlight.has(key))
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
        return this.revalidate(item.key, item.q);
      }),
    );
    if (generation !== this.generation || scope !== ((await this.deps.scope?.()) ?? ''))
      return bounded.map((q) => ({ ...q, ok: false, reason: 'no-token' }));
    return opts.remote ? results.map((r) => this.maskRemoteResult(r)) : results;
  }

  /**
   * Non-blocking lookup for latency-sensitive card reads: returns fresh or stale cache hits immediately
   * and warms cold/stale entries in the background instead of stalling the response on a ~1-2s GitHub fetch.
   */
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
      if (q.provider !== 'gitlab' && !this.inFlight.has(key) && !githubColdOrStale.has(key)) {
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

  /** Matching doorbells never causes a network read of unrelated PRs. Account-scoped. */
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
    try {
      this.deps.onObserved?.(q, result);
    } catch {
      // Observers are best-effort and never fail a status read.
    }
  }

  /** Fetch multiple GitHub PRs in one aliased batch while registering per-key in-flight promises. */
  private revalidateGithubBatch(items: ReadonlyArray<{ key: string; q: PrStatusQuery }>): void {
    const fetchPrBatch = this.deps.fetchPrBatch;
    if (!fetchPrBatch || items.length === 0) return;

    const generation = this.generation;
    const expectedScope = this.scope;
    const resolvers = new Map<string, (result: PrStatusResult) => void>();
    const promises = new Map<string, Promise<PrStatusResult>>();

    for (const { key } of items) {
      let resolve!: (result: PrStatusResult) => void;
      const promise = new Promise<PrStatusResult>((r) => {
        resolve = r;
      });
      resolvers.set(key, resolve);
      promises.set(key, promise);
      this.inFlight.set(key, promise);
    }

    let settled = false;
    const resolveAll = (results: PrStatusResult[]) => {
      if (settled) return;
      settled = true;
      for (let i = 0; i < items.length; i += 1) {
        const { key } = items[i]!;
        if (this.inFlight.get(key) === promises.get(key)) {
          this.inFlight.delete(key);
        }
        resolvers.get(key)?.(results[i]!);
      }
    };

    void (async () => {
      try {
        // 账号是按仓库选的(见 readToken 的注释),一次批量里的 PR 可能属于不同仓库,
        // 所以先按仓库取 token,只把同一个 token 的条目并成一次 aliased 查询。
        const repoKey = (q: PrStatusQuery) =>
          `${q.host ?? 'github.com'}/${q.owner}/${q.repo}`.toLowerCase();
        const reads = new Map<string, Awaited<ReturnType<PrStatusServiceDeps['readToken']>>>();
        try {
          // Distinct repositories resolve their credentials together: the fallback chain
          // (`gh auth token`, per-login tokens) is slow, and awaiting each repo in turn made
          // the whole batch as slow as the sum of them (审查 P2).
          const byRepo = new Map<string, PrStatusQuery>();
          for (const { q } of items) {
            const key = repoKey(q);
            if (!byRepo.has(key)) byRepo.set(key, q);
          }
          await Promise.all([...byRepo].map(async ([key, q]) => {
            // A thrown credential read fails only its own repository, never the batch.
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
        // 凭证批量读的这段时间里可能已经换过账号/设置（ipc 的 changed 回调会 invalidate）。
        // 已经读到的 token 属于上一个代次，带着它去发请求会拿到 401，还会经 mapFetchError
        // 反过来把刚重置的凭证源标成失败（审查 P2）。整批在网络之前就作废，交给变更通知重取。
        if (generation !== this.generation) {
          resolveAll(items.map(({ q }) => ({ ok: false, ...prStatusQuery(q), reason: 'no-token' })));
          return;
        }
        const byToken = new Map<string, number[]>();
        /** Only the entries whose own repository had no readable credential. */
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
        /** Batch 404s, kept per repository so one alternate-token read serves them all. */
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
        // Groups are independent accounts: run them together instead of one after another,
        // so one slow account does not delay the repositories of the others (审查 P2).
        await Promise.all([...byToken].map(async ([token, indexes]) => {
          try {
            const batchResults = await fetchPrBatch(token, indexes.map((idx) => items[idx]!.q));
            indexes.forEach((idx, n) => {
              const { q } = items[idx]!;
              const item = batchResults[n];
              // A batch 404 is the same evidence a single read gets: a private repository the
              // active account cannot see. Collect it per repository instead of re-reading
              // each PR with the rejected token first (审查 P2).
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
            // A failing group fails only its own entries; the other accounts still read.
            for (const idx of indexes) mapped[idx] = this.mapFetchError(items[idx]!.q, err, readSource(items[idx]!.q));
          }
        }));
        // One account recovery per repository, then one batch read with the recovered token.
        await Promise.all([...recoverable].map(async ([, { token, entries }]) => {
          const { q } = items[entries[0]!.idx]!;
          const alt = await this.deps.recoverToken?.(q, token).catch(() => null);
          if (alt && !alt.ok) {
            // Inconclusive probe: retryable, never cached as "not found".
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
            const recovered = await fetchPrBatch(alt.token, entries.map(({ idx }) => items[idx]!.q));
            entries.forEach(({ idx }, n) => mapOne(idx, recovered[n]));
          } catch (err) {
            for (const { idx } of entries) {
              mapped[idx] = this.mapFetchError(items[idx]!.q, err, readSource(items[idx]!.q));
            }
          }
        }));
        // A repository whose credential could not be read keeps its own failure: another
        // repository's `gh auth token` timeout must not blank a readable PR beside it.
        for (const [idx, reason] of unreadable) {
          mapped[idx] = { result: { ok: false, ...prStatusQuery(items[idx]!.q), reason } };
        }

        const hasCacheable = mapped.some(
          ({ result, forbiddenBackoff }) =>
            result.ok || result.reason === 'not-found' || forbiddenBackoff,
        );
        if (generation === this.generation && hasCacheable) {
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
        resolveAll(items.map(({ q }) => this.mapFetchError(q, err).result));
      }
    })();
  }

  /** One GitHub read per key at a time; both the stale and the cold path join it. */
  private revalidate(key: string, q: PrStatusQuery): Promise<PrStatusResult> {
    const inflight = this.inFlight.get(key);
    if (inflight) return inflight;

    const generation = this.generation;
    const expectedScope = this.scope;
    const p = this.fetchOne(q)
      .then(async ({ result, forbiddenBackoff }) => {
        // 只缓存确定性结果(ok / not-found)。其余失败都不写主缓存:
        //  - gh-missing / gh-not-logged-in / no-token:用户装完 gh 或登录后,
        //    下一次查询应立即生效(token source 自带 30s 负缓存兜底);
        //  - 瞬时网络抖动 / 临时 5xx:不缓存,下次查询立即重试;
        //  - 403 / 限流:记短退避窗(默认 30s,不覆盖有效 stale,切号/改凭证/refresh 立即清),
        //    避免无效或受限凭证触发无节制 403 请求风暴。
        if (
          generation === this.generation &&
          (result.ok || result.reason === 'not-found' || forbiddenBackoff)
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
          if (forbiddenBackoff) {
            this.recordForbiddenBackoff(
              key,
              this.now(),
              !result.ok && result.reason === 'gh-sso-required' ? 'gh-sso-required' : 'fetch-failed',
            );
            return result;
          }
          this.forbiddenBackoffUntil.delete(key);
          this.commitCachedResult(key, q, result);
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(key) === p) this.inFlight.delete(key);
      });
    this.inFlight.set(key, p);
    return p;
  }

  private async fetchOne(
    q: PrStatusQuery,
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
    if (!read.ok) {
      if (!gitlab && (read.reason === 'gh-missing' || read.reason === 'gh-not-logged-in')) {
        this.hasGithubAuthFailure = true;
      }
      // 超时 / 执行故障用户做不了什么,不引导;缺失与未登录交给 UI 引导。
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
      const remote = await this.fetchRemote(fetchPr, q, token, gitlab);
      return { result: this.buildOkResult(q, remote) };
    } catch (err) {
      return this.mapFetchError(q, err, credentialSource);
    }
  }

  /**
   * 私有仓库对没权限的账号回 404 而不是 403,所以 404 时按仓库换本机另一个已登录账号再读一次。
   * 401/403 与其它错误原样上抛:凭证失效、限流不能当成「换个账号就好」。
   */
  private async fetchRemote(
    fetchPr: (token: string, q: PrStatusQuery) => Promise<PrRemoteState>,
    q: PrStatusQuery,
    token: string,
    gitlab: boolean,
  ): Promise<PrRemoteState> {
    try {
      return await fetchPr(token, q);
    } catch (err) {
      if (gitlab || (err as { status?: unknown })?.status !== 404) throw err;
      const alt = await this.deps.recoverToken?.(q, token).catch(() => null);
      // 没查成本机是否有别的账号能读这个仓库:这次 404 不能当成「PR 不存在」记进缓存
      // (fetchOne 只缓存 ok / not-found),抛可重试的失败,下一次刷新重新探测。
      if (alt && !alt.ok) throw new Error('repo account recovery was inconclusive');
      if (!alt) throw err;
      return await fetchPr(alt.token, q);
    }
  }
}
