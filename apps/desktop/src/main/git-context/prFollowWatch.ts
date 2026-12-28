import type { PrStatusResult } from '@cindy/maker-shared';
import { parseSessionPrUrl, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { schedulePrTriggers, type PrChange } from '@cindy/maker-scheduler';
import type { MrRunObservation, Schedule, ScheduleRunTrigger } from '@cindy/maker-scheduler';
import { runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { runOutsideTaskActionContext } from '../maker-ipc/taskActionAuthorization';
import { PR_FOLLOW_END_GRACE_MS } from '../scheduler-host/prFollowEnd';
import { withoutScheduleReplyOrigin } from '../scheduler-host/replyOrigin';

import type { PrStatusQuery } from './prStatusService';

export const PR_WATCH_SOURCE = 'pr-status';
export const MIN_RETRIGGER_MS = 60_000;
export const MAX_DEFER_BACKOFF_MS = 15 * 60_000;
const CAPACITY_RETRY_MS = 5_000;
export const SIBLING_CONFLICT_DEBOUNCE_MS = 45_000;
export const RECONCILE_FALLBACK_MS = 30 * 60_000;
const MAX_TRACKED = 500;

export function computeDeferredBackoffMs(deferCount: number): number {
  if (deferCount <= 1) return MIN_RETRIGGER_MS;
  return Math.min(MAX_DEFER_BACKOFF_MS, MIN_RETRIGGER_MS * 2 ** (deferCount - 1));
}

export interface PrFollowWatchDeps {
  listActive(): Promise<Schedule[]>;
  hasSuccessfulPrRunSince?(id: string, since: number): Promise<boolean>;
  lastSuccessfulMrObservation?(id: string): Promise<MrRunObservation | null>;
  inflight(id: string): number;
  autoRunAllowed(): boolean;
  hasCapacity(schedule?: Schedule): boolean;
  isSessionBusy?(sessionId: string): boolean;
  canPrecheckBusyPrWatch?(schedule: Schedule): Promise<boolean>;
  refreshSiblingOpenPrs?(event: { owner: string; repo: string; mergedNumber: number }): Promise<void>;
  siblingConflictDebounceMs?: number;
  catchUpGraceMs?: number;
  runNow(id: string, trigger: ScheduleRunTrigger, expected: Schedule, observation?: MrRunObservation): Promise<{ runId: string; deferred?: boolean } | null>;
  now?: () => number;
  log?: { info?: (msg: string, meta?: unknown) => void; warn?: (msg: string, meta?: unknown) => void };
}

type OkStatus = Extract<PrStatusResult, { ok: true }>;

const ACTIONABLE_GITHUB_MERGE_STATES = new Set(['DIRTY', 'BEHIND']);

function normalizeMergeState(mergeState: string | null | undefined): string {
  if (!mergeState) return '';
  return mergeState.toUpperCase() === 'UNKNOWN' ? '' : mergeState;
}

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

function withKnownMrSummary(signature: string, fallback: string | undefined): string {
  if (!fallback) return signature;
  const [status, head, checks, threads, ...rest] = signature.split('|');
  const [, otherHead, otherChecks, otherThreads] = fallback.split('|');
  if (!head || head !== otherHead) return signature;
  return [status, head, checks || otherChecks, threads || otherThreads, ...rest].join('|');
}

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
  if (oldStatus === 'draft' && status === 'draft' && onlyChecksOrMergeabilityChanged) {
    return [];
  }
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

function hasNewMrWork(previous: string, current: string): boolean {
  if (changesBetween(previous, current, 'gitlab').length) return true;
  const [, , oldChecks, oldThreads] = previous.split('|');
  const [, , checks, threads] = current.split('|');
  return (!oldChecks && Number(checks?.split(',')[1]) > 0) || (!oldThreads && Number(threads) > 0);
}

function openPrWork(result: OkStatus): PrChange[] {
  if (result.status !== 'open') return [];
  const changes: PrChange[] = [];
  if (result.checks?.failed) changes.push('ci');
  if (result.unresolvedCount || result.reviewDecision === 'CHANGES_REQUESTED') changes.push('review');
  return changes.length || result.conflicts ? ['any', ...changes] : [];
}

function watchesChange(schedule: Schedule, url: string, changes: readonly WatchChange[]): boolean {
  if (schedulePrTriggers(schedule).some(rule => rule.url.toLowerCase() === url.toLowerCase() && (changes.includes(rule.change)
    || (changes.includes('reconcile') && rule.change === 'any' && !!schedule.preRunHook?.command)))) return true;
  return !url.toLowerCase().startsWith('https://github.com/') && schedule.prTrigger === undefined
    && !!schedule.preRunHook && new RegExp(`${escapeRegExp(url)}(?![0-9])`, 'i').test(schedule.preRunHook.command);
}

interface PendingWakeup {
  retry: () => Promise<void>;
  notBefore: number;
  schedule?: Schedule;
  targetSessionId?: string;
  busyDeferred?: boolean;
}

interface ObservedMergedState {
  mergedAt: number;
  observedAt: number;
}

function runDetached<T>(work: () => T): T {
  return withoutScheduleReplyOrigin(() =>
    runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(work)));
}

export class PrFollowWatch {
  private readonly signatures = new Map<string, string>();
  private readonly mergedStateByKey = new Map<string, ObservedMergedState>();
  private readonly reconciledUpdatedAt = new Map<string, string>();
  private readonly lastReconciledAt = new Map<string, number>();
  private readonly lastTriggered = new Map<string, number>();
  private readonly consecutiveDeferrals = new Map<string, number>();
  private readonly pending = new Map<string, PendingWakeup>();
  private readonly caughtUp = new Map<string, { key: string; updatedAt: string }>();
  private openedAt: number | undefined;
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
    this.caughtUp.clear();
    this.openedAt = undefined;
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

  open(): void {
    this.openedAt = this.now();
  }

  notifySessionIdle(sessionId: string): void {
    if (!sessionId || this.pending.size === 0) return;
    const now = this.now();
    let matched = false;
    for (const [id, entry] of this.pending) {
      if (entry.targetSessionId !== sessionId) continue;
      matched = true;
      this.consecutiveDeferrals.delete(id);
      if (entry.busyDeferred) {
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
    for (const [id, seen] of this.caughtUp) {
      if (seen.key === key && result.ok && seen.updatedAt !== result.metadata?.updated_at) this.caughtUp.delete(id);
    }
    const changes = changesBetween(previous, signature, query.provider);
    if (query.provider === 'github' && (changes.includes('merged') ||
      (previous === undefined && result.ok && result.status === 'merged'))) {
      this.scheduleSiblingConflictRefresh(query.owner, query.repo, query.prNumber);
    }
    if (!changes.length) {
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
      if (previous === undefined && result.ok && this.deps.catchUpGraceMs !== undefined) {
        void this.catchUp(query, result, this.deps.catchUpGraceMs).catch(error =>
          this.deps.log?.warn?.('PR start comparison failed', { error: String(error) }));
      }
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
  }

  private scheduleSiblingConflictRefresh(owner: string, repo: string, mergedNumber: number): void {
    if (!this.deps.autoRunAllowed() || !this.deps.refreshSiblingOpenPrs) return;
    const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    const existing = this.siblingRefreshTimers.get(repoKey);
    if (existing) clearTimeout(existing);
    const generation = this.generation;
    const delayMs = this.deps.siblingConflictDebounceMs ?? SIBLING_CONFLICT_DEBOUNCE_MS;
    const timer = runDetached(() => setTimeout(() => {
      this.siblingRefreshTimers.delete(repoKey);
      if (generation !== this.generation || !this.deps.autoRunAllowed()) return;
      void this.deps.refreshSiblingOpenPrs?.({ owner, repo, mergedNumber }).catch((error) => {
        this.deps.log?.warn?.('pr follow watch sibling conflict refresh failed', {
          repo: repoKey,
          mergedNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, Math.max(0, delayMs)));
    timer.unref?.();
    this.siblingRefreshTimers.set(repoKey, timer);
  }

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

  private async catchUp(query: PrStatusQuery, result: OkStatus, graceMs: number): Promise<void> {
    const url = sessionPrUrl(query);
    const signature = this.observedSignature(query)!;
    const generation = this.generation;
    const isCurrent = () => generation === this.generation;
    const openedAt = this.openedAt ??= this.now();
    const updatedAt = result.metadata?.updated_at;
    for (const schedule of await this.deps.listActive()) {
      const rule = schedule.prTrigger;
      if (!rule || rule.url.toLowerCase() !== url.toLowerCase() || schedule.createdAt >= openedAt || rule.change === 'merged') continue;
      let changes: readonly WatchChange[];
      if (rule.change === 'any' && (query.provider === 'gitlab' || schedule.preRunHook?.command)) {
        if (query.provider === 'gitlab' || !schedule.manual) continue;
        changes = ['reconcile'];
      } else {
        const last = await this.deps.lastSuccessfulMrObservation?.(schedule.id);
        const missed = last?.url === url.toLowerCase() ? changesBetween(last.signature, signature, query.provider) : openPrWork(result);
        if (!missed.includes(rule.change)) continue;
        changes = [rule.change];
      }
      if (!isCurrent()) return;
      if (this.pending.has(schedule.id) || this.lastTriggered.has(schedule.id)) continue;
      this.defer(schedule.id, () => {
        if (typeof updatedAt === 'string' && updatedAt) this.caughtUp.set(schedule.id, { key: prStatusKey(query), updatedAt });
        return this.trigger(url, changes, isCurrent, schedule.id);
      }, { notBefore: this.now() + graceMs, schedule });
    }
  }

  observedSignature(query: PrStatusQuery): string | undefined {
    return this.signatures.get(prStatusKey(query));
  }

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

  async notify(url: string, isCurrent: () => boolean = () => true): Promise<void> {
    await this.trigger(url, ['any'], isCurrent, undefined, undefined, undefined, this.caughtUp);
  }

  async notifyChange(url: string, change: WatchChange, isCurrent: () => boolean): Promise<void> {
    await this.trigger(url, [change], isCurrent, undefined, undefined, undefined, this.caughtUp);
  }

  private scheduleRetryTimer(minDelayMs = 0): void {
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
    this.retryTimer = runDetached(() => setTimeout(() => {
      this.retryTimer = undefined;
      this.retryTimerAt = undefined;
      this.retryPending();
    }, Math.max(0, targetAt - now)));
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
    void (async () => {
      let capacityBlocked = false;
      try {
        do {
          this.retryPendingAgain = false;
          capacityBlocked = false;
          const now = this.now();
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

  private async trigger(url: string, changes: readonly WatchChange[], isCurrent: () => boolean = () => true, onlyScheduleId?: string, mergedAt?: number, mrRecovery?: MrRecovery, handled?: ReadonlyMap<string, { key: string }>): Promise<void> {
    if (!url || !isCurrent() || !this.deps.autoRunAllowed()) return;
    const ref = parseSessionPrUrl(url);
    const signature = mrRecovery?.signature ?? (ref ? this.observedSignature(ref) : undefined);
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
      (!onlyScheduleId || schedule.id === onlyScheduleId) && !(ref && handled?.get(schedule.id)?.key === prStatusKey(ref)) && watchesChange(schedule, url, changes));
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
      if (schedule.webhookTrigger?.source?.preset === 'github-app') continue;
      const retry = () => this.trigger(url, changes, isCurrent, schedule.id, mergedAt, mrRecovery);
      const targetSessionId = schedule.targetSessionId;
      const busy = targetSessionId && this.deps.isSessionBusy?.(targetSessionId);
      const canPrecheck = busy && await this.deps.canPrecheckBusyPrWatch?.(schedule);
      if (!isCurrent() || this.generation !== generation) return;
      if (busy && !canPrecheck && this.deps.isSessionBusy?.(targetSessionId)) {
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
      void runDetached(() =>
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
