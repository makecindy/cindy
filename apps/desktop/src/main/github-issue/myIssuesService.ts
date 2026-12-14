import type {
  GithubEnhancementSource,
  MyIssueItem,
  MyIssueSource,
  MyIssuesDegradedReason,
  MyIssuesResult,
  MyIssuesSnapshot,
  SubmittedIssueRecord,
} from '../../shared/myIssues.js';
import { myIssueUrl } from '../../shared/myIssues.js';
import { createLogger } from '../logger.js';

const log = createLogger('github-issue/my-issues');

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_ENHANCEMENT_TIMEOUT_MS = 8_000;

const MIN_FALLBACK_BUDGET_MS = 1_500;

const DEFAULT_PLATFORM_TIMEOUT_MS = 12_000;
export const SEARCH_PAGE_SIZE = 100;

export interface GithubEnhancementViewer {
  source: GithubEnhancementSource;
  login: string;
  token?: string;
  instanceId?: string;
}

export interface RemoteIssue {
  number: number;
  title: string;
  htmlUrl: string;
  state: 'open' | 'closed';
  labels: string[];
  createdAt: string;
  updatedAt: string | null;
  commentCount: number | null;
}

export interface RemoteIssuePage {
  issues: RemoteIssue[];
  totalCount: number | null;
}

export type PlatformIssuesOutcome =
  | { ok: true; page: RemoteIssuePage }
  | { ok: false; reason: MyIssuesDegradedReason };

export interface MyIssuesServiceDeps {
  readLedger: () => SubmittedIssueRecord[];
  fetchPlatformIssues: () => Promise<PlatformIssuesOutcome>;
  resolveGithubEnhancement: () => Promise<GithubEnhancementViewer | null>;
  searchAuthoredIssues: (
    viewer: GithubEnhancementViewer,
    login: string,
  ) => Promise<RemoteIssuePage>;
  searchAuthoredIssuesFallback?: (login: string) => Promise<RemoteIssuePage | null>;
  writeSnapshot?: (snapshot: MyIssuesSnapshot) => void;
  readScope: () => string;
  cacheTtlMs?: number;
  enhancementTimeoutMs?: number;
  platformTimeoutMs?: number;
  now?: () => number;
}

export const STALE_ACCOUNT_SCOPE_CODE = 'stale-account-scope';

export function isStaleAccountScopeError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    (err as { myIssuesErrorCode?: unknown }).myIssuesErrorCode === STALE_ACCOUNT_SCOPE_CODE
  );
}

function staleAccountScopeError(): Error {
  return Object.assign(
    new Error('active account changed while the issue list was loading; result discarded'),
    { myIssuesErrorCode: STALE_ACCOUNT_SCOPE_CODE },
  );
}

export type ChannelState = 'ok' | 'absent' | 'failed' | 'unknown';

export interface ChannelHealth {
  platform: ChannelState;
  ledger: ChannelState;
  enhancement: ChannelState;
}

export function isSnapshotWorthy(health: ChannelHealth): boolean {
  return [health.platform, health.ledger, health.enhancement].every(
    (state) => state === 'ok' || state === 'absent',
  );
}

interface CacheEntry {
  at: number;
  scope: string;
  result: MyIssuesResult;
}

export class MyIssuesService {
  private readonly deps: MyIssuesServiceDeps;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private cache: CacheEntry | null = null;
  private inFlight: {
    scope: string;
    epoch: number;
    promise: Promise<MyIssuesResult>;
  } | null = null;
  private cacheEpoch = 0;

  constructor(deps: MyIssuesServiceDeps) {
    this.deps = deps;
    this.ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  async list(options: { force?: boolean } = {}): Promise<MyIssuesResult> {
    const scope = this.deps.readScope();
    if (
      !options.force &&
      this.cache &&
      this.cache.scope === scope &&
      this.now() - this.cache.at < this.ttlMs
    ) {
      return this.cache.result;
    }
    const epochAtStart = this.cacheEpoch;
    if (
      this.inFlight &&
      this.inFlight.scope === scope &&
      this.inFlight.epoch === epochAtStart
    ) {
      return this.inFlight.promise;
    }
    const promise = this.load()
      .then(({ result, health }) => this.settle(result, health, scope, epochAtStart))
      .finally(() => {
        if (this.inFlight?.promise === promise) this.inFlight = null;
      });
    this.inFlight = { scope, epoch: epochAtStart, promise };
    return promise;
  }

  private settle(
    result: MyIssuesResult,
    health: ChannelHealth,
    scope: string,
    epochAtStart: number,
  ): MyIssuesResult {
    if (this.deps.readScope() !== scope) {
      throw staleAccountScopeError();
    }
    if (this.cacheEpoch === epochAtStart) {
      this.cache = { at: this.now(), scope, result };
      if (isSnapshotWorthy(health)) {
        this.persistSnapshot(result);
      } else {
        log.debug('skipped the my-issues snapshot write; this result lost content', health);
      }
    }
    return result;
  }

  private persistSnapshot(result: MyIssuesResult): void {
    const write = this.deps.writeSnapshot;
    if (!write) return;
    try {
      write({
        items: result.items,
        githubEnhancement: result.githubEnhancement,
        cachedAt: new Date(this.now()).toISOString(),
      });
    } catch (err) {
      log.warn('writing the my-issues snapshot failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  invalidate(): void {
    this.cache = null;
    this.cacheEpoch += 1;
  }

  private async load(): Promise<{ result: MyIssuesResult; health: ChannelHealth }> {
    const ledger = this.readLedgerSafely();

    const [platform, enhancement] = await Promise.all([
      this.loadPlatform(),
      this.loadGithubEnhancement(),
    ]);

    const result: MyIssuesResult = {
      items: mergeIssues(ledger.records, enhancement.issues, platform.issues),
      githubEnhancement: enhancement.viewer
        ? { login: enhancement.viewer.login, source: enhancement.viewer.source }
        : null,
      githubEnhancementFailed: enhancement.state === 'failed',
      degraded: platform.degraded,
      truncated: platform.truncated || enhancement.truncated,
    };
    return {
      result,
      health: {
        platform: platform.state,
        ledger: ledger.state,
        enhancement: enhancement.state,
      },
    };
  }

  private readLedgerSafely(): { records: SubmittedIssueRecord[]; state: ChannelState } {
    try {
      return { records: this.deps.readLedger(), state: 'ok' };
    } catch (err) {
      log.warn('reading the submitted-issue ledger failed; continuing without it', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { records: [], state: 'failed' };
    }
  }

  private async loadPlatform(): Promise<{
    issues: RemoteIssue[];
    degraded: MyIssuesDegradedReason | null;
    truncated: boolean;
    state: ChannelState;
  }> {
    let outcome: PlatformIssuesOutcome;
    try {
      outcome = await this.withDeadline(
        () => this.deps.fetchPlatformIssues(),
        this.deps.platformTimeoutMs ?? DEFAULT_PLATFORM_TIMEOUT_MS,
        'platform',
      );
    } catch (err) {
      log.warn('platform issues fetch failed', { error: errorText(err) });
      return { issues: [], degraded: 'fetch-failed', truncated: false, state: 'failed' };
    }
    if (!outcome.ok) {
      log.debug('platform issues unavailable', { reason: outcome.reason });
      return {
        issues: [],
        degraded: outcome.reason,
        truncated: false,
        state: outcome.reason === 'platform-unavailable' ? 'absent' : 'failed',
      };
    }
    return {
      issues: outcome.page.issues,
      degraded: null,
      truncated: isTruncated(outcome.page),
      state: 'ok',
    };
  }

  private async loadGithubEnhancement(): Promise<{
    viewer: GithubEnhancementViewer | null;
    issues: RemoteIssue[];
    truncated: boolean;
    state: ChannelState;
  }> {
    let resolved: GithubEnhancementViewer | null = null;
    const resolution: { at: 'pending' | 'none' | 'resolved' | 'failed' } = { at: 'pending' };
    const budgetMs = this.deps.enhancementTimeoutMs ?? DEFAULT_ENHANCEMENT_TIMEOUT_MS;
    const startedAt = this.now();
    try {
      return await this.withDeadline(async () => {
        resolved = await this.deps.resolveGithubEnhancement().then(
          (viewer) => {
            resolution.at = viewer ? 'resolved' : 'none';
            return viewer;
          },
          (err: unknown) => {
            resolution.at = 'failed';
            throw err;
          },
        );
        const viewer = resolved;
        if (!viewer) return { viewer: null, issues: [], truncated: false, state: 'absent' as const };
        try {
          const page = await this.deps.searchAuthoredIssues(viewer, viewer.login);
          return {
            viewer,
            issues: page.issues,
            truncated: isTruncated(page),
            state: 'ok' as const,
          };
        } catch (err) {
          const willRetry = this.canTryFallback(viewer, budgetMs, startedAt);
          log.warn(
            willRetry
              ? 'github enhancement search failed; trying the fallback channel'
              : 'github enhancement search failed; no fallback channel to try',
            { source: viewer.source, error: errorText(err) },
          );
          if (!willRetry) {
            return { viewer, issues: [], truncated: false, state: 'failed' as const };
          }
          return await this.searchViaFallback(viewer);
        }
      }, budgetMs, 'enhancement');
    } catch (err) {
      log.debug('github enhancement unavailable', { error: errorText(err) });
      const state: ChannelState =
        resolution.at === 'resolved' || resolution.at === 'failed'
          ? 'failed'
          : resolution.at === 'none'
            ? 'absent'
            : 'unknown';
      return { viewer: resolved, issues: [], truncated: false, state };
    }
  }

  private canTryFallback(
    viewer: GithubEnhancementViewer,
    budgetMs: number,
    startedAt: number,
  ): boolean {
    if (!this.deps.searchAuthoredIssuesFallback || viewer.source !== 'ghost') return false;
    if (budgetMs <= 0) return true;
    return budgetMs - (this.now() - startedAt) >= MIN_FALLBACK_BUDGET_MS;
  }

  private async searchViaFallback(viewer: GithubEnhancementViewer): Promise<{
    viewer: GithubEnhancementViewer;
    issues: RemoteIssue[];
    truncated: boolean;
    state: ChannelState;
  }> {
    const fallback = this.deps.searchAuthoredIssuesFallback;
    if (!fallback) {
      return { viewer, issues: [], truncated: false, state: 'failed' };
    }
    try {
      const page = await fallback(viewer.login);
      if (!page) {
        log.warn('no fallback channel available for the github enhancement');
        return { viewer, issues: [], truncated: false, state: 'failed' };
      }
      log.info('github enhancement recovered through the fallback channel', {
        count: page.issues.length,
      });
      return { viewer, issues: page.issues, truncated: isTruncated(page), state: 'ok' };
    } catch (err) {
      log.warn('github enhancement fallback search failed too', { error: errorText(err) });
      return { viewer, issues: [], truncated: false, state: 'failed' };
    }
  }

  private withDeadline<T>(run: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
    if (timeoutMs <= 0) return run();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`my-issues ${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const settleOk = (value: T) => {
        clearTimeout(timer);
        resolve(value);
      };
      const settleErr = (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      };
      try {
        run().then(settleOk, settleErr);
      } catch (err) {
        settleErr(err);
      }
    });
  }
}

export function mergeIssues(
  ledger: SubmittedIssueRecord[],
  authored: RemoteIssue[],
  platform: RemoteIssue[] = [],
): MyIssueItem[] {
  const byNumber = new Map<number, MyIssueItem>();

  for (const record of ledger) {
    byNumber.set(record.number, ledgerOnlyItem(record));
  }
  for (const issue of platform) {
    byNumber.set(issue.number, overlayRemote(byNumber.get(issue.number), issue, 'cindy-tool'));
  }
  for (const issue of authored) {
    byNumber.set(issue.number, overlayRemote(byNumber.get(issue.number), issue, 'github-account'));
  }

  return [...byNumber.values()].sort((a, b) => {
    const delta = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return delta !== 0 ? delta : b.number - a.number;
  });
}

function overlayRemote(
  existing: MyIssueItem | undefined,
  issue: RemoteIssue,
  source: MyIssueSource,
): MyIssueItem {
  const sources: MyIssueSource[] = existing ? [...existing.sources] : [];
  if (!sources.includes(source)) sources.push(source);
  return {
    number: issue.number,
    url: myIssueUrl(issue.number),
    title: issue.title,
    type: issueTypeFromLabels(issue.labels) ?? existing?.type ?? null,
    state: issue.state,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    commentCount: issue.commentCount,
    sources: sortSources(sources),
  };
}

function sortSources(sources: MyIssueSource[]): MyIssueSource[] {
  const order: MyIssueSource[] = ['cindy-tool', 'github-account'];
  return order.filter((source) => sources.includes(source));
}

function ledgerOnlyItem(record: SubmittedIssueRecord): MyIssueItem {
  return {
    number: record.number,
    url: myIssueUrl(record.number),
    title: record.title,
    type: record.type,
    state: 'unknown',
    createdAt: record.submittedAt,
    updatedAt: null,
    commentCount: null,
    sources: sourcesFromLedger(record),
  };
}

function sourcesFromLedger(record: SubmittedIssueRecord): MyIssueSource[] {
  return sortSources(
    record.identity === 'github-user' ? ['cindy-tool', 'github-account'] : ['cindy-tool'],
  );
}

export function issueTypeFromLabels(labels: string[]): 'bug' | 'feature' | null {
  const lowered = labels.map((label) => label.toLowerCase());
  if (lowered.includes('bug')) return 'bug';
  if (lowered.includes('feature')) return 'feature';
  return null;
}

function isTruncated(page: RemoteIssuePage): boolean {
  return page.totalCount !== null && page.totalCount > page.issues.length;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
