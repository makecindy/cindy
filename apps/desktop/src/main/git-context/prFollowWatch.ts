/**
 * Match verified PR changes to active automations. Explicit conditions apply to
 * event-only and recurring tasks. Older recurring pre-run checks may identify
 * their PR in the command. Script bodies never authorize an event.
 *
 * The first successful read establishes a baseline. A verified merge timestamp
 * can recover a merge since the automation last ran. Busy or throttled tasks
 * retain one local wakeup, subject to their current rule and account.
 */
import type { PrStatusResult } from '@cindy/maker-shared';
import { parseSessionPrUrl, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { schedulePrTriggers, type PrChange } from '@cindy/maker-scheduler';
import type { MrRunObservation, Schedule, ScheduleRunTrigger } from '@cindy/maker-scheduler';
import { runTaskActionRequest } from '../maker-ipc/taskActionAuthorization';
import { PR_FOLLOW_END_GRACE_MS } from '../scheduler-host/prFollowEnd';

import type { PrStatusQuery } from './prStatusService';

export const PR_WATCH_SOURCE = 'pr-status';
/** Two host triggers of one schedule at least this far apart; the cron covers the rest. */
export const MIN_RETRIGGER_MS = 60_000;
/** Cap exponential backoff when a schedule is repeatedly deferred because its bound session is busy. */
export const MAX_DEFER_BACKOFF_MS = 15 * 60_000;
/** Short poll interval only while waiting for a free local concurrency slot / inflight run. */
const CAPACITY_RETRY_MS = 5_000;
/** Debounce window after a followed GitHub PR merges before batch-checking sibling open PRs for merge conflicts. */
export const SIBLING_CONFLICT_DEBOUNCE_MS = 45_000;
/** Bounded fallback when GitHub metadata lacks updated_at across repeated overflow batches; preserves 30m human-wait backoff. */
export const RECONCILE_FALLBACK_MS = 30 * 60_000;
/** How many PR baselines are kept (LRU by insertion). */
const MAX_TRACKED = 500;

/** Exponential retry delay on consecutive busy deferrals (1m → 2m → 4m → 8m → 15m cap). */
export function computeDeferredBackoffMs(deferCount: number): number {
  if (deferCount <= 1) return MIN_RETRIGGER_MS;
  return Math.min(MAX_DEFER_BACKOFF_MS, MIN_RETRIGGER_MS * 2 ** (deferCount - 1));
}

export interface PrFollowWatchDeps {
  /** Active schedules (CRUD view, bot routines excluded). */
  listActive(): Promise<Schedule[]>;
  /** Completed PR-triggered executions survive restarts and failed timed lookups. */
  hasSuccessfulPrRunSince?(id: string, since: number): Promise<boolean>;
  lastSuccessfulMrObservation?(id: string): Promise<MrRunObservation | null>;
  /** Runs of this schedule in flight right now. */
  inflight(id: string): number;
  /** False on a passive instance: automatic runs belong to another instance sharing the data. */
  autoRunAllowed(): boolean;
  /** The scheduler has a free concurrency slot right now (lightweight precheck slot when schedule has preRunHook). */
  hasCapacity(schedule?: Schedule): boolean;
  /** Optional probe for whether the schedule's bound target session is currently running a turn/busy. */
  isSessionBusy?(sessionId: string): boolean;
  /** Optional batched refresh of sibling open PRs in the same repo after a followed GitHub PR merges. */
  refreshSiblingOpenPrs?(event: { owner: string; repo: string; mergedNumber: number }): Promise<void>;
  /** Override for sibling conflict debounce delay (ms); defaults to SIBLING_CONFLICT_DEBOUNCE_MS. */
  siblingConflictDebounceMs?: number;
  runNow(id: string, trigger: ScheduleRunTrigger, expected: Schedule, observation?: MrRunObservation): Promise<{ runId: string; deferred?: boolean } | null>;
  now?: () => number;
  log?: { info?: (msg: string, meta?: unknown) => void; warn?: (msg: string, meta?: unknown) => void };
}

type OkStatus = Extract<PrStatusResult, { ok: true }>;

const ACTIONABLE_GITHUB_MERGE_STATES = new Set(['DIRTY', 'BEHIND']);

/** GitHub reports UNKNOWN while recomputing mergeability after a base push; treat it as absent. */
function normalizeMergeState(mergeState: string | null | undefined): string {
  if (!mergeState) return '';
  return mergeState.toUpperCase() === 'UNKNOWN' ? '' : mergeState;
}

/** What a follow-up cares about; volatile fields (revision, observedAt) stay out. */
export function prStatusSignature(result: PrStatusResult): string | null {
  if (!result.ok) return null;
  const ok = result as OkStatus;
  const checks = ok.checks
    ? [ok.checks.total, ok.checks.failed, ok.checks.passed, ok.checks.pending, ok.checks.skipped].join(',')
    : '';
  return [
    ok.status,
    ok.headSha ?? '',
    checks,
    ok.unresolvedCount ?? '',
    ok.provider === 'gitlab' ? (ok.mergeState ?? '') : normalizeMergeState(ok.mergeState),
    ok.conflicts ?? '',
    ok.reviewDecision ?? '',
    ...(ok.provider === 'gitlab' ? [
      ok.metadata?.user_notes_count ?? '', ok.metadata?.pipeline_status ?? '',
      ok.metadata?.blocking_discussions_resolved ?? '', ok.metadata?.pipeline_id ?? '',
      ok.metadata?.pipeline_finished_at ?? '',
    ] : []),
  ].join('|');
}

/** Optional GraphQL fields describe one MR head. A missing count is unknown, including when zero was last observed. */
function withKnownMrSummary(signature: string, fallback: string | undefined): string {
  if (!fallback) return signature;
  const [status, head, checks, threads, ...rest] = signature.split('|');
  const [, otherHead, otherChecks, otherThreads] = fallback.split('|');
  if (!head || head !== otherHead) return signature;
  return [status, head, checks || otherChecks, threads || otherThreads, ...rest].join('|');
}

/** On the same PR head, carry forward known GitHub mergeability and summary fields across transient UNKNOWN/null reads. */
function withKnownGithubSummary(signature: string, fallback: string | undefined): string {
  if (!fallback) return signature;
  const parts = signature.split('|');
  const other = fallback.split('|');
  if (!parts[1] || parts[1] !== other[1]) return signature;
  for (const idx of [2, 3, 4, 5, 6] as const) {
    if (!parts[idx] && other[idx]) parts[idx] = other[idx];
  }
  return parts.join('|');
}

/** When mergeability first resolves on the same head to a non-actionable state, establish baseline without waking. */
function withBenignGithubBaseline(previous: string, current: string): string {
  const parts = previous.split('|');
  const next = current.split('|');
  if (!parts[1] || parts[1] !== next[1]) return previous;
  if (!parts[4] && next[4] && !ACTIONABLE_GITHUB_MERGE_STATES.has(next[4].toUpperCase())) {
    parts[4] = next[4];
  }
  if (!parts[5] && next[5] === 'false') {
    parts[5] = next[5];
  }
  return parts.join('|');
}

function parseCheckCounts(checks: string): [number, number, number, number, number] | null {
  if (!checks) return null;
  const parts = checks.split(',').map(Number);
  if (parts.length !== 5 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts as [number, number, number, number, number];
}

/**
 * Pure mid-flight CI count ticks (jobs registering or passing while other checks remain
 * pending, with unchanged failure count) do not need immediate full-snapshot wakeups.
 * Wakes still fire immediately whenever `failed` changes, when all pending checks finish
 * (`pending: >0 -> 0`), or when completed check counts change while `pending === 0`.
 */
function isNonActionableCiProgress(oldChecks: string, checks: string): boolean {
  const prev = parseCheckCounts(oldChecks);
  const next = parseCheckCounts(checks);
  if (!prev || !next) return false;
  const [, oldFailed, , oldPending] = prev;
  const [, failed, , pending] = next;
  if (failed !== oldFailed || pending === 0) return false;
  return oldPending >= 0 && pending > 0;
}

export function changesBetween(previous: string | undefined, current: string | undefined, provider?: PrStatusQuery['provider']): PrChange[] {
  if (!previous || !current || previous === current) return [];
  // When detail first becomes available, establish its baseline without treating it as a change.
  if (provider === 'gitlab') {
    current = withKnownMrSummary(current, previous);
    previous = withKnownMrSummary(previous, current);
    if (previous === current) return [];
  } else {
    current = withKnownGithubSummary(current, previous);
    previous = withBenignGithubBaseline(previous, current);
    if (previous === current) return [];
  }
  const [oldStatus, oldHead, oldChecks, oldThreads, oldMergeState, oldConflicts, oldReview, oldNotes, oldPipeline, oldBlocking, oldPipelineId, oldFinishedAt] = previous.split('|');
  const [status, head, checks, threads, mergeState, conflicts, review, notes, pipeline, blocking, pipelineId, finishedAt] = current.split('|');
  const onlyChecksOrMergeabilityChanged =
    oldStatus === status &&
    oldHead === head &&
    oldThreads === threads &&
    oldReview === review &&
    oldNotes === notes &&
    oldPipeline === pipeline &&
    oldBlocking === blocking &&
    oldPipelineId === pipelineId &&
    oldFinishedAt === finishedAt;
  // Draft PRs stay silent on CI/mergeability churn; leaving draft, closing/merging, new commits,
  // or human review/thread changes still wake immediately.
  if (oldStatus === 'draft' && status === 'draft' && onlyChecksOrMergeabilityChanged) {
    return [];
  }
  // Suppress mid-flight CI count ticks (e.g. pending 40 -> 39) when nothing else changed.
  if (
    onlyChecksOrMergeabilityChanged &&
    oldMergeState === mergeState &&
    oldConflicts === conflicts &&
    oldChecks !== checks &&
    isNonActionableCiProgress(oldChecks, checks)
  ) {
    return [];
  }
  const changes: PrChange[] = ['any'];
  if (oldStatus !== status && status === 'merged') changes.push('merged');
  if ((checks && checks !== oldChecks) || (pipeline && pipeline !== oldPipeline) ||
      (pipelineId && pipelineId !== oldPipelineId) || (finishedAt && finishedAt !== oldFinishedAt)) changes.push('ci');
  if ((review && review !== oldReview) || (threads && threads !== oldThreads) || (notes && notes !== oldNotes) || (blocking && blocking !== oldBlocking)) changes.push('review');
  return changes;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type WatchChange = PrChange | 'reconcile';

interface MrRecovery {
  signature: string;
  actionable: boolean;
}

// A REST-only read may first learn about failed jobs or open discussions after
// GraphQL recovers. Known healthy details alone do not require a model run.
function hasNewMrWork(previous: string, current: string): boolean {
  if (changesBetween(previous, current, 'gitlab').length) return true;
  const [, , oldChecks, oldThreads] = previous.split('|');
  const [, , checks, threads] = current.split('|');
  return (!oldChecks && Number(checks?.split(',')[1]) > 0) || (!oldThreads && Number(threads) > 0);
}

function watchesChange(schedule: Schedule, url: string, changes: readonly WatchChange[]): boolean {
  if (schedulePrTriggers(schedule).some(rule => rule.url.toLowerCase() === url.toLowerCase() && (changes.includes(rule.change)
    || (changes.includes('reconcile') && rule.change === 'any' && !!schedule.preRunHook?.command)))) return true;
  // Preserve existing non-GitHub (GitLab MR) pre-run checks.
  return !url.toLowerCase().startsWith('https://github.com/') && schedule.prTrigger === undefined
    && !!schedule.preRunHook && new RegExp(`${escapeRegExp(url)}(?![0-9])`, 'i').test(schedule.preRunHook.command);
}

interface PendingWakeup {
  retry: () => Promise<void>;
  notBefore: number;
  schedule?: Schedule;
  targetSessionId?: string;
  /** True when deferred before executing (session busy / runner deferred), eligible for immediate idle wakeup. */
  busyDeferred?: boolean;
}

interface ObservedMergedState {
  mergedAt: number;
  observedAt: number;
}

export class PrFollowWatch {
  private readonly signatures = new Map<string, string>();
  private readonly mergedStateByKey = new Map<string, ObservedMergedState>();
  private readonly reconciledUpdatedAt = new Map<string, string>();
  private readonly lastReconciledAt = new Map<string, number>();
  private readonly lastTriggered = new Map<string, number>();
  private readonly consecutiveDeferrals = new Map<string, number>();
  /** Keep one doorbell per schedule, so retrying a busy follower cannot rerun its siblings. */
  private readonly pending = new Map<string, PendingWakeup>();
  /** Debounced per-repo sibling merge-conflict refresh timers keyed by `owner/repo` lowercase. */
  private readonly siblingRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimerAt: number | undefined;
  private drainingPending = false;
  private retryPendingAgain = false;
  private readonly now: () => number;

  constructor(private readonly deps: PrFollowWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  reset(): void {
    this.signatures.clear();
    this.mergedStateByKey.clear();
    this.reconciledUpdatedAt.clear();
    this.lastReconciledAt.clear();
    this.lastTriggered.clear();
    this.consecutiveDeferrals.clear();
    this.pending.clear();
    for (const timer of this.siblingRefreshTimers.values()) clearTimeout(timer);
    this.siblingRefreshTimers.clear();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryTimerAt = undefined;
    this.drainingPending = false;
    this.retryPendingAgain = false;
    this.generation++;
  }

  private generation = 0;

  /** Wake deferred schedules bound to a session that just finished its turn without waiting for busy backoff. */
  notifySessionIdle(sessionId: string): void {
    if (!sessionId || this.pending.size === 0) return;
    const now = this.now();
    let matched = false;
    for (const [id, entry] of this.pending) {
      if (entry.targetSessionId !== sessionId) continue;
      matched = true;
      this.consecutiveDeferrals.delete(id);
      if (entry.busyDeferred) {
        // Prior attempt deferred before running the turn/hook, so allow immediate wakeup now that the session is idle.
        this.lastTriggered.delete(id);
      }
      entry.notBefore = now;
    }
    if (matched) {
      this.retryPending();
    }
  }

  private recordMergedState(key: string, result: PrStatusResult): void {
    if (!result.ok) return;
    if (result.status !== 'merged') {
      this.mergedStateByKey.delete(key);
      return;
    }
    const now = this.now();
    const existing = this.mergedStateByKey.get(key);
    const parsedMergedAt = Date.parse(String(result.metadata?.merged_at ?? ''));
    const mergedAt = Number.isFinite(parsedMergedAt) ? parsedMergedAt : existing?.mergedAt;
    if (mergedAt === undefined) return;
    this.mergedStateByKey.delete(key);
    this.mergedStateByKey.set(key, {
      mergedAt,
      observedAt: existing?.observedAt ?? now,
    });
    if (this.mergedStateByKey.size > MAX_TRACKED) {
      this.mergedStateByKey.delete(this.mergedStateByKey.keys().next().value!);
    }
  }

  /** Record a fresh status; trigger the watching schedules when it changed. Never throws. */
  observe(query: PrStatusQuery, result: PrStatusResult): void {
    const fresh = prStatusSignature(result);
    if (fresh === null) return;
    const key = prStatusKey(query);
    this.recordMergedState(key, result);
    const previous = this.signatures.get(key);
    const signature = query.provider === 'gitlab'
      ? withKnownMrSummary(fresh, previous)
      : withKnownGithubSummary(fresh, previous);
    this.signatures.delete(key);
    this.signatures.set(key, signature);
    if (this.signatures.size > MAX_TRACKED) this.signatures.delete(this.signatures.keys().next().value!);
    const changes = changesBetween(previous, signature, query.provider);
    if (!changes.length) {
      // Seed reconciledUpdatedAt on the initial baseline read so later overflow sweeps
      // do not emit redundant `reconcile` triggers for PRs whose updated_at never moved.
      if (
        previous === undefined &&
        this.deps.autoRunAllowed() &&
        result.ok &&
        typeof result.metadata?.updated_at === 'string' &&
        result.metadata.updated_at
      ) {
        this.markCommentReconciled(query, result.metadata.updated_at);
      }
      this.retryPending();
      if (previous === undefined && result.ok && (result.status === 'merged' || (query.provider === 'gitlab' && result.status === 'closed'))) {
        const mergedAt = Date.parse(String((result.status === 'merged' ? result.metadata?.merged_at : result.metadata?.closed_at) ?? ''));
        if (Number.isFinite(mergedAt)) {
          const changes: PrChange[] = query.provider !== 'gitlab' ? ['merged'] : result.status === 'merged' ? ['merged', 'any'] : ['any'];
          void this.trigger(sessionPrUrl(query), changes, undefined, undefined, mergedAt).catch(error =>
            this.deps.log?.warn?.('PR merge reconciliation failed', { error: String(error) }));
        }
      }
      return;
    }
    const url = sessionPrUrl(query);
    if (this.deps.autoRunAllowed() && result.ok && typeof result.metadata?.updated_at === 'string' && result.metadata.updated_at) {
      this.markCommentReconciled(query, result.metadata.updated_at);
    }
    void this.trigger(url, changes).catch((error) => {
      this.deps.log?.warn?.('pr follow watch trigger failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // GitHub App PR webhooks exclude `push` to default branch; when a followed PR merges,
    // batch-refresh sibling open followed PRs in the same repo after a short debounce so
    // newly conflicting (`DIRTY`) PRs wake promptly even under long webhook fallback intervals.
    if (query.provider === 'github' && changes.includes('merged') && this.deps.refreshSiblingOpenPrs) {
      this.scheduleSiblingConflictRefresh(query.owner, query.repo, query.prNumber);
    }
  }

  private scheduleSiblingConflictRefresh(owner: string, repo: string, mergedNumber: number): void {
    if (!this.deps.autoRunAllowed() || !this.deps.refreshSiblingOpenPrs) return;
    const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    const existing = this.siblingRefreshTimers.get(repoKey);
    if (existing) clearTimeout(existing);
    const generation = this.generation;
    const delayMs = this.deps.siblingConflictDebounceMs ?? SIBLING_CONFLICT_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      this.siblingRefreshTimers.delete(repoKey);
      if (generation !== this.generation || !this.deps.autoRunAllowed()) return;
      void this.deps.refreshSiblingOpenPrs?.({ owner, repo, mergedNumber }).catch((error) => {
        this.deps.log?.warn?.('pr follow watch sibling conflict refresh failed', {
          repo: repoKey,
          mergedNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.siblingRefreshTimers.set(repoKey, timer);
  }

  /** Following may start after CI failed or review arrived. Process existing work once, even if the status never changes. */
  async reconcileInitialMrWork(schedule: Schedule, result: OkStatus): Promise<void> {
    const rule = schedule.prTrigger;
    if (result.provider !== 'gitlab' || result.status !== 'open' || rule?.change !== 'any' ||
        sessionPrUrl(result).toLowerCase() !== rule.url.toLowerCase()) return;
    const observed = this.observedSignature(result);
    const signature = observed ?? prStatusSignature(result)!;
    const actionable = Boolean(result.conflicts || result.checks?.failed || result.unresolvedCount ||
      result.metadata?.pipeline_status === 'failed' || result.metadata?.blocking_discussions_resolved === false);
    const generation = this.generation;
    const isCurrent = () => generation === this.generation && this.observedSignature(result) === observed;
    await this.trigger(rule.url, ['any'], isCurrent, schedule.id, undefined, { signature, actionable });
  }

  /** Snapshot the observer baseline before refreshing an explicit event. */
  observedSignature(query: PrStatusQuery): string | undefined {
    return this.signatures.get(prStatusKey(query));
  }

  /**
   * Overflow / reconnect reconciliation wakes the PR check when `updated_at` advanced
   * (or was never reconciled); if `updated_at` is absent, falls back once per bounded window
   * rather than looping every minute.
   */
  needsCommentReconcile(query: PrStatusQuery, updatedAt: string | undefined): boolean {
    const key = prStatusKey(query);
    if (updatedAt) {
      return this.reconciledUpdatedAt.get(key) !== updatedAt;
    }
    const lastAt = this.lastReconciledAt.get(key);
    return lastAt === undefined || this.now() - lastAt >= RECONCILE_FALLBACK_MS;
  }

  markCommentReconciled(query: PrStatusQuery, updatedAt: string | undefined): void {
    const key = prStatusKey(query);
    this.lastReconciledAt.delete(key);
    this.lastReconciledAt.set(key, this.now());
    if (this.lastReconciledAt.size > MAX_TRACKED) {
      this.lastReconciledAt.delete(this.lastReconciledAt.keys().next().value!);
    }
    if (!updatedAt) return;
    this.reconciledUpdatedAt.delete(key);
    this.reconciledUpdatedAt.set(key, updatedAt);
    if (this.reconciledUpdatedAt.size > MAX_TRACKED) {
      this.reconciledUpdatedAt.delete(this.reconciledUpdatedAt.keys().next().value!);
    }
  }

  /** An authenticated doorbell may represent a new comment without changing status counts. */
  async notify(url: string, isCurrent: () => boolean = () => true): Promise<void> {
    await this.trigger(url, ['any'], isCurrent);
  }

  async notifyChange(url: string, change: WatchChange, isCurrent: () => boolean): Promise<void> {
    await this.trigger(url, [change], isCurrent);
  }

  private scheduleRetryTimer(minDelayMs = 0): void {
    // This only schedules local checks; it makes no GitHub API requests.
    if (this.pending.size === 0) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryTimerAt = undefined;
      return;
    }
    const now = this.now();
    let earliest = Infinity;
    for (const entry of this.pending.values()) {
      if (entry.notBefore < earliest) earliest = entry.notBefore;
    }
    const targetAt = Math.max(earliest, now + minDelayMs);
    if (this.retryTimer && this.retryTimerAt !== undefined && this.retryTimerAt <= targetAt) {
      return;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimerAt = targetAt;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryTimerAt = undefined;
      this.retryPending();
    }, Math.max(0, targetAt - now));
    this.retryTimer.unref?.();
  }

  private retryPending(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryTimerAt = undefined;
    if (this.drainingPending) {
      this.retryPendingAgain = true;
      return;
    }
    if (this.pending.size === 0) return;
    this.drainingPending = true;
    const generation = this.generation;
    // Drain due entries sequentially and re-check capacity before each schedule so a backlog
    // cannot burst past maxConcurrentRuns in a single microtask wave.
    void (async () => {
      let capacityBlocked = false;
      try {
        do {
          this.retryPendingAgain = false;
          capacityBlocked = false;
          const now = this.now();
          // Snapshot only the ids: each retry awaits, and meanwhile a newer trigger may run the
          // schedule (consuming its wakeup) or replace the wakeup. Always act on the live entry.
          for (const id of Array.from(this.pending.keys())) {
            if (generation !== this.generation) return;
            const entry = this.pending.get(id);
            if (!entry || entry.notBefore > now) continue;
            if (!this.deps.hasCapacity(entry.schedule)) {
              capacityBlocked = true;
              continue;
            }
            this.pending.delete(id);
            await entry.retry().catch(() => undefined);
          }
        } while (this.retryPendingAgain && this.pending.size > 0 && generation === this.generation);
      } finally {
        if (generation === this.generation) {
          this.drainingPending = false;
          if (this.pending.size > 0) {
            this.scheduleRetryTimer(capacityBlocked ? CAPACITY_RETRY_MS : 0);
          }
        }
      }
    })();
  }

  private defer(
    id: string,
    retry: () => Promise<void>,
    opts: { notBefore: number; schedule?: Schedule; targetSessionId?: string; busyDeferred?: boolean },
  ): void {
    this.pending.set(id, {
      retry,
      notBefore: opts.notBefore,
      schedule: opts.schedule,
      targetSessionId: opts.targetSessionId,
      busyDeferred: opts.busyDeferred,
    });
    this.scheduleRetryTimer();
  }

  private async trigger(url: string, changes: readonly WatchChange[], isCurrent: () => boolean = () => true, onlyScheduleId?: string, mergedAt?: number, mrRecovery?: MrRecovery): Promise<void> {
    if (!url || !isCurrent() || !this.deps.autoRunAllowed()) return;
    const ref = parseSessionPrUrl(url);
    const signature = mrRecovery?.signature ?? (ref?.provider === 'gitlab' ? this.observedSignature(ref) : undefined);
    const generation = this.generation;
    const observation = signature ? { url: url.toLowerCase(), signature } : undefined;
    if (mrRecovery && onlyScheduleId && observation) {
      const last = await this.deps.lastSuccessfulMrObservation?.(onlyScheduleId);
      if (!isCurrent() || this.generation !== generation) return;
      if (last?.url === observation.url) {
        if (!hasNewMrWork(last.signature, observation.signature)) return;
        observation.signature = withKnownMrSummary(observation.signature, last.signature);
      } else if (!mrRecovery.actionable) return;
    }
    const schedules = (await this.deps.listActive()).filter((schedule) =>
      (!onlyScheduleId || schedule.id === onlyScheduleId) && watchesChange(schedule, url, changes));
    const now = this.now();
    const knownMerge =
      mergedAt !== undefined
        ? { mergedAt, observedAt: now }
        : ref
          ? this.mergedStateByKey.get(prStatusKey(ref))
          : undefined;
    for (const schedule of schedules) {
      if (!isCurrent() || this.generation !== generation) return;
      if (schedule.status !== 'active' || (schedule.expireAt !== undefined && schedule.expireAt <= now) || (!schedule.prTrigger && (!schedule.recurring || schedule.manual))) {
        this.consecutiveDeferrals.delete(schedule.id);
        continue;
      }
      if (knownMerge) {
        const createdAfterMerge = schedule.createdAt >= knownMerge.mergedAt;
        if (mergedAt !== undefined && createdAfterMerge) continue;
        if (!createdAfterMerge && (mergedAt !== undefined || (schedule.recurring && !schedule.manual))) {
          if (await this.deps.hasSuccessfulPrRunSince?.(schedule.id, knownMerge.mergedAt)) {
            this.consecutiveDeferrals.delete(schedule.id);
            continue;
          }
          if (!isCurrent() || this.generation !== generation) return;
          if (
            mergedAt === undefined &&
            schedule.recurring &&
            !schedule.manual &&
            now - knownMerge.observedAt >= PR_FOLLOW_END_GRACE_MS
          ) {
            this.consecutiveDeferrals.delete(schedule.id);
            continue;
          }
        }
      }
      // Explicit App triggers own the event filter and durable queue. Do not run
      // the same task again through the implicit PR-follow wakeup path.
      if (schedule.webhookTrigger?.source?.preset === 'github-app') continue;
      const retry = () => this.trigger(url, changes, isCurrent, schedule.id, mergedAt, mrRecovery);
      const targetSessionId = schedule.targetSessionId;
      // Avoid churning scheduler/preRunHook when the bound session is already running a turn:
      // park one wakeup with exponential backoff and wake immediately on session idle.
      if (targetSessionId && this.deps.isSessionBusy?.(targetSessionId)) {
        const deferCount = (this.consecutiveDeferrals.get(schedule.id) ?? 0) + 1;
        this.consecutiveDeferrals.set(schedule.id, deferCount);
        this.defer(schedule.id, retry, {
          notBefore: now + computeDeferredBackoffMs(deferCount),
          schedule,
          targetSessionId,
          busyDeferred: true,
        });
        continue;
      }
      if (this.deps.inflight(schedule.id) > 0 || !this.deps.hasCapacity(schedule)) {
        this.defer(schedule.id, retry, {
          notBefore: now + CAPACITY_RETRY_MS,
          schedule,
          targetSessionId,
        });
        continue;
      }
      const last = this.lastTriggered.get(schedule.id);
      const minDelay = computeDeferredBackoffMs(this.consecutiveDeferrals.get(schedule.id) ?? 0);
      if (last !== undefined && now - last < minDelay) {
        this.defer(schedule.id, retry, {
          notBefore: last + minDelay,
          schedule,
          targetSessionId,
        });
        continue;
      }
      this.pending.delete(schedule.id);
      this.lastTriggered.set(schedule.id, now);
      const isReconcileOnly = changes.length === 1 && changes[0] === 'reconcile';
      this.deps.log?.info?.('pr follow watch: status changed, running schedule now', { scheduleId: schedule.id, url });
      // This run belongs to the configured schedule, even if the observing tool call expired.
      void runTaskActionRequest(() =>
        this.deps.runNow(
          schedule.id,
          {
            kind: 'watch',
            source: PR_WATCH_SOURCE,
            detail: url,
            ...(isReconcileOnly ? { reason: 'reconcile' as const } : {}),
          },
          schedule,
          observation,
        ))
        .then(result => {
          // The next cron tick only checks status. Keep the event after a runner defers its work,
          // applying bounded exponential backoff (1m → 2m → 4m → 8m → 15m) until idle wakeup.
          if (result?.deferred) {
            if (isCurrent() && this.generation === generation && !this.pending.has(schedule.id)) {
              const deferCount = (this.consecutiveDeferrals.get(schedule.id) ?? 0) + 1;
              this.consecutiveDeferrals.set(schedule.id, deferCount);
              this.defer(schedule.id, retry, {
                notBefore: this.now() + computeDeferredBackoffMs(deferCount),
                schedule,
                targetSessionId,
                busyDeferred: true,
              });
            }
          } else {
            this.consecutiveDeferrals.delete(schedule.id);
          }
        })
        .catch((error) => {
          this.deps.log?.warn?.('pr follow watch runNow failed', {
            scheduleId: schedule.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }
}
