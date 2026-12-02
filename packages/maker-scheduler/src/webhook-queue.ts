import { effectiveScheduleMaxConcurrency, type Schedule, type ScheduleWebhookEvent } from './types.js';
import {
  pluginEventMatches,
  pluginEventSourceId,
  pluginPublishedEventMatches,
  toPluginWebhookEvent,
  type PluginPublishedEvent,
} from './plugin-events.js';
import { isManagedWebhookSource } from './webhook-formats.js';

/** Host policy, not user-configurable: bursts from one push collapse and wake at most once per gap. */
export const SCHEDULE_WEBHOOK_LIMITS = {
  debounceMs: 15_000,
  minGapMs: 5 * 60_000,
  /** Plugin events (e.g. IM/chat replies) use a shorter 15s cooldown instead of 5m. */
  pluginMinGapMs: 15_000,
  retryMs: 30_000,
  batchEvents: 20,
  receiptsPerSchedule: 2_000,
  receiptTtlMs: 24 * 60 * 60_000,
} as const;

export interface ScheduleWebhookEndpointState {
  /** Local trigger identity; optional for queue files from earlier versions. */
  endpointId?: string;
  pending: ScheduleWebhookEvent[];
  /** Still recoverable until the durable run hands off to actual execution. */
  preparing?: { events: ScheduleWebhookEvent[]; omitted: number; firstPendingAt?: number };
  /** Events merged into the pending batch but dropped from its detail list. */
  omitted: number;
  firstPendingAt?: number;
  lastStartedAt?: number;
  lastReceivedAt?: number;
  received: number;
  ignored: number;
  /** Number of webhook-triggered runs handed off in the current maxRuns budget window. */
  dispatched?: number;
  /** Timestamp when dispatched reached webhookTrigger.maxRuns. */
  limitReachedAt?: number;
  receipts: Record<string, number>;
}

export interface ScheduleWebhookQueueState {
  port?: number;
  endpoints: Record<string, ScheduleWebhookEndpointState>;
}

type RetryBatch = NonNullable<ScheduleWebhookEndpointState['preparing']> & {
  endpointId?: string;
  previousStartedAt?: number;
  previousDispatched?: number;
};

type DeferredConcurrentRetry = NonNullable<ScheduleWebhookEndpointState['preparing']> & {
  endpointId?: string;
  /** True when the batch already incremented dispatched during onRunCreated and must refund 1 slot. */
  refundBudget: boolean;
  /** True when the batch failed/deferred before onRunCreated cleared endpoint.preparing. */
  clearPreparing: boolean;
};

export interface ScheduleWebhookQueueDeps {
  load(): Promise<ScheduleWebhookQueueState>;
  /** Must be durable before it resolves: delivery is acknowledged after this. */
  save(state: ScheduleWebhookQueueState): Promise<void>;
  getSchedule(id: string): Promise<Schedule | null>;
  isBusy(id: string, maxConcurrency?: number): boolean;
  /** Await onRunCreated after persisting the run and before dispatch. A rejected
   * handoff must prevent dispatch. `deferred` means no effects and permits retry. */
  fire(id: string, batch: { events: ScheduleWebhookEvent[]; omitted: number }, onRunCreated: () => Promise<void>): Promise<{ deferred?: boolean }>;
  /** Called once after the Nth run finishes handoff when webhookTrigger.maxRuns is reached. */
  onMaxRunsReached?(id: string, info: { maxRuns: number; dispatched: number }): void | Promise<void>;
  now(): number;
  onError?(message: string, detail: Record<string, unknown>): void;
}

export type ScheduleWebhookAcceptResult = 'queued' | 'duplicate' | 'ignored' | 'filtered';

const emptyEndpoint = (): ScheduleWebhookEndpointState => ({ pending: [], omitted: 0, received: 0, ignored: 0, receipts: {} });

/** The configured name of an event, either `event` or `event.action`. */
export function scheduleWebhookEventMatches(allowed: readonly string[] | undefined, event: Pick<ScheduleWebhookEvent, 'event' | 'action'>): boolean {
  if (!allowed?.length) return true;
  return allowed.includes(event.event) || (event.action !== undefined && allowed.includes(`${event.event}.${event.action}`));
}

function matchesTrigger(trigger: Schedule['webhookTrigger'], event: ScheduleWebhookEvent): boolean {
  const source = trigger?.source;
  // Plugin events only ever match plugin sources, and only from the plugin the user chose.
  if (source?.preset === 'plugin') return pluginEventMatches(source.sources, event);
  if (event.source !== undefined) return false;
  if (!scheduleWebhookEventMatches(trigger?.events, event)) return false;
  if (source?.preset === 'github-app') {
    return source.repositories.some(repo => repo.toLowerCase() === event.repository?.toLowerCase())
      && (source.number === undefined || event.number === source.number);
  }
  // An address-based sender narrowed to one item (e.g. a specific GitLab issue).
  if (source && 'number' in source && source.number !== undefined) {
    return event.number === source.number && event.repository?.toLowerCase() === source.repository;
  }
  return true;
}

function isPluginBatch(
  endpoint: ScheduleWebhookEndpointState,
  retry?: RetryBatch,
  deferredConcurrent?: DeferredConcurrentRetry,
): boolean {
  const events = retry?.events ?? deferredConcurrent?.events ?? endpoint.preparing?.events ?? endpoint.pending;
  return events.some((event) => typeof event.source === 'string' && event.source.startsWith('plugin:'));
}

function hasReachedMaxRuns(schedule: Schedule, endpoint?: Pick<ScheduleWebhookEndpointState, 'dispatched'>): boolean {
  const maxRuns = schedule.webhookTrigger?.maxRuns;
  return maxRuns !== undefined && (endpoint?.dispatched ?? 0) >= maxRuns;
}

function canReceive(
  schedule: Schedule | null,
  now: number,
  endpoint?: Pick<ScheduleWebhookEndpointState, 'dispatched'>,
): schedule is Schedule {
  return Boolean(schedule?.webhookTrigger)
    && schedule?.status === 'active'
    && !(schedule.expireAt !== undefined && schedule.expireAt <= now)
    && !hasReachedMaxRuns(schedule, endpoint);
}

/**
 * Durable per-schedule doorbell. An accepted event survives restart until its run starts; a started
 * run is not replayed, because the host cannot prove it produced no external side effects.
 */
export class ScheduleWebhookQueue {
  private state: ScheduleWebhookQueueState = { endpoints: {} };
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Schedules currently holding the pump lock (prepare→handoff for concurrent schedules, full fire for serial). */
  private readonly running = new Set<string>();
  /** Number of in-flight fire() promises per schedule (allows concurrent event runs when maxConcurrency > 1). */
  private readonly activeFires = new Map<string, number>();
  /** Per-schedule cancellation generation bumped by forget()/discardQueued() so earlier preparations abort cleanly. */
  private readonly cancelGenerations = new Map<string, number>();
  // A known no-effects deferral may outlive a failed restore write. Retain it
  // until the next successful transaction, without replaying started runs on restart.
  private readonly retries = new Map<string, RetryBatch>();
  /** Post-handoff deferred batches for concurrent schedules; retained in memory until persisted back to pending without clobbering sibling runs. */
  private readonly deferredConcurrentRetries = new Map<string, DeferredConcurrentRetry[]>();
  private writes: Promise<unknown> = Promise.resolve();
  private stopped = true;

  constructor(private readonly deps: ScheduleWebhookQueueDeps) {}

  async start(): Promise<void> {
    this.state = await this.deps.load();
    this.stopped = false;
    for (const id of Object.keys(this.state.endpoints)) this.arm(id);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  ids(): string[] {
    return Object.keys(this.state.endpoints);
  }

  get port(): number | undefined {
    return this.state.port;
  }

  async setPort(port: number): Promise<void> {
    if (this.state.port === port) return;
    await this.mutate(state => { state.port = port; });
  }

  snapshot(id: string): Pick<ScheduleWebhookEndpointState, 'lastReceivedAt' | 'received' | 'ignored' | 'dispatched' | 'limitReachedAt'> {
    const { lastReceivedAt, received = 0, ignored = 0, dispatched = 0, limitReachedAt } = this.state.endpoints[id] ?? {};
    return { lastReceivedAt, received, ignored, dispatched, ...(limitReachedAt !== undefined ? { limitReachedAt } : {}) };
  }

  /** Reachability only (ping, or an event outside the filter); kept in memory until the next save. */
  touch(id: string): void {
    (this.state.endpoints[id] ??= emptyEndpoint()).lastReceivedAt = this.deps.now();
  }

  async accept(id: string, event: ScheduleWebhookEvent): Promise<ScheduleWebhookAcceptResult> {
    return (await this.acceptBatch(id, [event]))[0]!;
  }

  /** Match a plugin event against untruncated fields before persisting its bounded doorbell copy. */
  async acceptPlugin(
    id: string,
    plugin: string,
    published: PluginPublishedEvent,
    expectedEndpointId?: string,
  ): Promise<ScheduleWebhookAcceptResult> {
    if (this.stopped) throw new Error('schedule webhook queue is stopped');
    const deliveryId = `${pluginEventSourceId(plugin)}:${published.id}`;
    const result = await this.mutate(async (state): Promise<ScheduleWebhookAcceptResult> => {
      const schedule = await this.deps.getSchedule(id);
      const now = this.deps.now();
      const endpointId = schedule?.webhookTrigger?.endpointId;
      if (expectedEndpointId && endpointId !== expectedEndpointId) return 'ignored';
      const endpoint = state.endpoints[id] ??= emptyEndpoint();
      if (endpointId && endpoint.endpointId && endpoint.endpointId !== endpointId) {
        this.discardPending(endpoint);
        endpoint.receipts = {};
        endpoint.dispatched = 0;
        endpoint.limitReachedAt = undefined;
      }
      if (endpointId) endpoint.endpointId = endpointId;
      endpoint.lastReceivedAt = now;
      if (endpoint.receipts[deliveryId] !== undefined && now - endpoint.receipts[deliveryId] < SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs) {
        return 'duplicate';
      }
      const source = schedule?.webhookTrigger?.source;
      if (source?.preset !== 'plugin' || !pluginPublishedEventMatches(source.sources, plugin, published)) {
        return 'filtered';
      }
      const outcome = canReceive(schedule, now, endpoint) ? 'queued' : 'ignored';
      if (outcome === 'queued') {
        const priorityFields = source.sources
          .filter((item) => item.plugin === plugin)
          .flatMap((item) => (item.filters ?? []).map((filter) => filter.field));
        endpoint.received += 1;
        endpoint.pending.push(toPluginWebhookEvent(plugin, published, now, priorityFields));
        endpoint.firstPendingAt ??= now;
        this.capPending(endpoint);
      } else {
        endpoint.ignored += 1;
      }
      endpoint.receipts[deliveryId] = now;
      this.pruneReceipts(endpoint, now);
      return outcome;
    });
    if (result === 'queued') this.arm(id);
    return result;
  }

  /** Details, receipts and upstream omitted counts form one durable admission. */
  async acceptBatch(id: string, events: ScheduleWebhookEvent[], omitted = 0, expectedEndpointId?: string): Promise<ScheduleWebhookAcceptResult[]> {
    if (this.stopped) throw new Error('schedule webhook queue is stopped');
    const results = await this.mutate(async state => {
      // Read after earlier writes finish, not from the host's asynchronous cache.
      const schedule = await this.deps.getSchedule(id);
      const now = this.deps.now();
      const endpointId = schedule?.webhookTrigger?.endpointId;
      if (expectedEndpointId && endpointId !== expectedEndpointId) return events.map(() => 'ignored' as const);
      const endpoint = state.endpoints[id] ??= emptyEndpoint();
      if (endpointId && endpoint.endpointId && endpoint.endpointId !== endpointId) {
        this.discardPending(endpoint);
        endpoint.receipts = {};
        endpoint.dispatched = 0;
        endpoint.limitReachedAt = undefined;
      }
      if (endpointId) endpoint.endpointId = endpointId;
      endpoint.lastReceivedAt = now;
      const results = events.map((event): ScheduleWebhookAcceptResult => {
        if (endpoint.receipts[event.deliveryId] !== undefined && now - endpoint.receipts[event.deliveryId] < SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs) return 'duplicate';
        if (!matchesTrigger(schedule?.webhookTrigger, event)) return 'filtered';
        const result = canReceive(schedule, now, endpoint) ? 'queued' : 'ignored';
        if (result === 'queued') {
          endpoint.received += 1;
          endpoint.pending.push(event);
          endpoint.firstPendingAt ??= now;
          this.capPending(endpoint);
        } else {
          endpoint.ignored += 1;
        }
        endpoint.receipts[event.deliveryId] = now;
        return result;
      });
      if (results.includes('queued') && omitted > 0) endpoint.omitted += omitted;
      this.pruneReceipts(endpoint, now);
      return results;
    });
    if (results.includes('queued')) this.arm(id);
    return results;
  }

  /** Called when a schedule was deleted or its trigger removed. */
  async forget(id: string): Promise<void> {
    this.bumpCancelGeneration(id);
    this.retries.delete(id);
    this.deferredConcurrentRetries.delete(id);
    if (!this.state.endpoints[id]) return;
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    await this.mutate(state => { delete state.endpoints[id]; });
    this.retries.delete(id);
    this.deferredConcurrentRetries.delete(id);
  }

  /** Discard queued/in-flight events when a schedule pauses, keeping counters (e.g. dispatched / limitReachedAt) visible. */
  async discardQueued(id: string): Promise<void> {
    this.bumpCancelGeneration(id);
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.retries.delete(id);
    this.deferredConcurrentRetries.delete(id);
    if (!this.state.endpoints[id]) return;
    await this.mutate(state => {
      const endpoint = state.endpoints[id];
      if (!endpoint) return;
      this.discardPending(endpoint);
    });
  }

  /** Reset the maxRuns counter when a paused schedule resumes or its maxRuns budget is updated. */
  async resetDispatched(id: string): Promise<void> {
    const endpoint = this.state.endpoints[id];
    const hasActivity = this.running.has(id) || (this.activeFires.get(id) ?? 0) > 0;
    if (!endpoint && !hasActivity) return;
    if (!hasActivity && (endpoint?.dispatched ?? 0) === 0 && endpoint?.limitReachedAt === undefined) return;
    await this.mutate(state => {
      const current = state.endpoints[id];
      if (!current) return;
      current.dispatched = 0;
      current.limitReachedAt = undefined;
    });
  }

  private bumpCancelGeneration(id: string): void {
    this.cancelGenerations.set(id, (this.cancelGenerations.get(id) ?? 0) + 1);
  }

  private isCancelledSince(id: string, generation: number): boolean {
    return (this.cancelGenerations.get(id) ?? 0) !== generation;
  }

  private capPending(endpoint: ScheduleWebhookEndpointState): void {
    const excess = endpoint.pending.length - SCHEDULE_WEBHOOK_LIMITS.batchEvents;
    if (excess <= 0) return;
    endpoint.pending.splice(0, excess);
    endpoint.omitted += excess;
  }

  /** Eviction instead of rejection: a forgotten receipt costs at most one extra coalesced wake. */
  private pruneReceipts(endpoint: ScheduleWebhookEndpointState, now: number): void {
    const live = Object.entries(endpoint.receipts).filter(([, at]) => now - at < SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs);
    const kept = live.length > SCHEDULE_WEBHOOK_LIMITS.receiptsPerSchedule
      ? live.sort((a, b) => a[1] - b[1]).slice(live.length - SCHEDULE_WEBHOOK_LIMITS.receiptsPerSchedule)
      : live;
    endpoint.receipts = Object.fromEntries(kept);
  }

  private mutate<T>(change: (state: ScheduleWebhookQueueState) => T | Promise<T>): Promise<T> {
    // Serialize read/modify/save, not just writes: failures must leave both the
    // committed state and later arrivals intact, without rollback over a newer event.
    const write = this.writes.catch(() => undefined).then(async () => {
      const snapshot = structuredClone(this.state);
      const retries = [...this.retries];
      for (const [id, batch] of retries) {
        const endpoint = snapshot.endpoints[id];
        if (!endpoint || endpoint.endpointId !== batch.endpointId) continue;
        endpoint.preparing ??= batch;
        this.restorePreparing(endpoint);
        endpoint.lastStartedAt = batch.previousStartedAt;
        endpoint.dispatched = batch.previousDispatched;
      }
      const concurrentRetries = [...this.deferredConcurrentRetries.entries()].map(
        ([id, list]) => [id, [...list]] as const,
      );
      for (const [id, list] of concurrentRetries) {
        const endpoint = snapshot.endpoints[id];
        if (!endpoint) continue;
        for (const item of list) {
          if (endpoint.endpointId !== item.endpointId) continue;
          if (item.clearPreparing) endpoint.preparing = undefined;
          endpoint.pending = [...item.events, ...endpoint.pending];
          endpoint.omitted += item.omitted;
          endpoint.firstPendingAt = item.firstPendingAt !== undefined
            ? Math.min(item.firstPendingAt, endpoint.firstPendingAt ?? item.firstPendingAt)
            : endpoint.firstPendingAt;
          this.capPending(endpoint);
          if (item.refundBudget && (endpoint.dispatched ?? 0) > 0) {
            endpoint.dispatched = (endpoint.dispatched ?? 1) - 1;
          }
        }
      }
      const result = await change(snapshot);
      await this.deps.save(snapshot);
      this.state = snapshot;
      for (const [id, batch] of retries) {
        if (this.retries.get(id) === batch) this.retries.delete(id);
      }
      for (const [id, committed] of concurrentRetries) {
        const live = this.deferredConcurrentRetries.get(id);
        if (!live) continue;
        const remaining = live.filter(item => !committed.includes(item));
        if (remaining.length) this.deferredConcurrentRetries.set(id, remaining);
        else this.deferredConcurrentRetries.delete(id);
      }
      return result;
    });
    this.writes = write;
    return write;
  }

  private arm(id: string, atLeastMs = 0): void {
    const endpoint = this.state.endpoints[id];
    const deferredConcurrent = this.deferredConcurrentRetries.get(id)?.[0];
    if (
      this.stopped
      || !endpoint
      || (!endpoint.pending.length && !endpoint.preparing && !this.retries.has(id) && !deferredConcurrent)
      || this.running.has(id)
    ) return;
    const now = this.deps.now();
    const retry = this.retries.get(id);
    const minGapMs = isPluginBatch(endpoint, retry, deferredConcurrent)
      ? SCHEDULE_WEBHOOK_LIMITS.pluginMinGapMs
      : SCHEDULE_WEBHOOK_LIMITS.minGapMs;
    const dueAt = Math.max(
      (retry?.firstPendingAt ?? deferredConcurrent?.firstPendingAt ?? endpoint.preparing?.firstPendingAt ?? endpoint.firstPendingAt ?? now) + SCHEDULE_WEBHOOK_LIMITS.debounceMs,
      ((retry ? retry.previousStartedAt : endpoint.lastStartedAt) ?? 0) + minGapMs,
      now + atLeastMs,
    );
    const previous = this.timers.get(id);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.pump(id).catch((error) => {
        this.deps.onError?.('schedule webhook pump failed', { scheduleId: id, error: String(error) });
        this.arm(id, SCHEDULE_WEBHOOK_LIMITS.retryMs);
      });
    }, Math.max(0, dueAt - now));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(id, timer);
  }

  private async pump(id: string): Promise<void> {
    if (this.stopped || this.running.has(id)) return;
    this.running.add(id);
    const cancelGen = this.cancelGenerations.get(id) ?? 0;
    let pumpLockReleased = false;
    let retry = true;
    const releasePumpLock = (delayMs: number): void => {
      if (pumpLockReleased) return;
      pumpLockReleased = true;
      this.running.delete(id);
      this.arm(id, delayMs);
    };
    try {
      const schedule = await this.deps.getSchedule(id);
      const maxConcurrency = effectiveScheduleMaxConcurrency(schedule);
      const concurrent = maxConcurrency > 1;
      if (this.stopped || this.deps.isBusy(id, maxConcurrency) || (this.activeFires.get(id) ?? 0) >= maxConcurrency) return;
      const batch = await this.mutate(state => {
        const endpoint = state.endpoints[id];
        if (!endpoint) return;
        // Earlier queue files have no identity; retain their existing recovery
        // behavior. Newly accepted batches always retain their own route id.
        endpoint.endpointId ??= schedule?.webhookTrigger?.endpointId;
        // A previous preparation failed, or the process exited before handoff.
        this.restorePreparing(endpoint);
        if (!canReceive(schedule, this.deps.now(), endpoint) || endpoint.endpointId !== schedule.webhookTrigger?.endpointId) {
          this.discardPending(endpoint);
          return;
        }
        const itemScoped = !!schedule.webhookTrigger?.source && 'number' in schedule.webhookTrigger.source
          && schedule.webhookTrigger.source.number !== undefined;
        if (isManagedWebhookSource(schedule.webhookTrigger?.source) || itemScoped) {
          // Recheck restored data too: earlier test builds persisted unscoped
          // github.reconcile markers that must never bypass selected filters.
          const retained = endpoint.pending.filter(event => matchesTrigger(schedule.webhookTrigger, event));
          endpoint.ignored += endpoint.pending.length - retained.length;
          endpoint.pending = retained;
          if (!retained.length) {
            endpoint.omitted = 0;
            endpoint.firstPendingAt = undefined;
          }
        }
        if (!endpoint.pending.length) return;
        const preparing = { events: endpoint.pending, omitted: endpoint.omitted, firstPendingAt: endpoint.firstPendingAt };
        endpoint.preparing = preparing;
        endpoint.pending = [];
        endpoint.omitted = 0;
        endpoint.firstPendingAt = undefined;
        return {
          ...preparing,
          endpointId: endpoint.endpointId,
          previousStartedAt: endpoint.lastStartedAt,
          previousDispatched: endpoint.dispatched,
        };
      });
      if (!batch || this.stopped || this.isCancelledSince(id, cancelGen)) return;
      let handedOff = false;
      let discarded = false;
      this.activeFires.set(id, (this.activeFires.get(id) ?? 0) + 1);
      try {
        const result = await this.deps.fire(id, { events: batch.events, omitted: batch.omitted }, async () => {
          // Remote refresh and run persistence may outlive the earlier check.
          // Re-read at the durable handoff, before the caller can dispatch.
          const latest = await this.deps.getSchedule(id);
          const accepted = await this.mutate(state => {
            const current = state.endpoints[id];
            if (this.stopped) throw new Error('webhook batch cancelled before dispatch');
            if (this.isCancelledSince(id, cancelGen) || !current?.preparing || current.endpointId !== batch.endpointId) return false;
            if (!canReceive(latest, this.deps.now(), current) || latest.webhookTrigger?.endpointId !== batch.endpointId) {
              current.ignored += current.preparing.events.length + current.preparing.omitted;
              current.preparing = undefined;
              return false;
            }
            const now = this.deps.now();
            current.preparing = undefined;
            current.lastStartedAt = now;
            current.dispatched = (current.dispatched ?? 0) + 1;
            return true;
          });
          discarded = !accepted || this.isCancelledSince(id, cancelGen);
          if (discarded) throw new Error('schedule webhook no longer active before dispatch');
          handedOff = true;
          // Concurrent schedules only hold the pump lock across prepare -> handoff so
          // subsequent batches (after minGapMs) can launch in parallel up to maxConcurrency.
          if (concurrent) releasePumpLock(0);
        });
        retry = !discarded && !this.isCancelledSince(id, cancelGen) && (Boolean(result.deferred) || !handedOff);
      } catch (error) {
        retry = !discarded && !this.isCancelledSince(id, cancelGen) && !handedOff;
        if (!discarded) this.deps.onError?.('schedule webhook run failed', { scheduleId: id, error: String(error) });
      } finally {
        const remaining = (this.activeFires.get(id) ?? 1) - 1;
        if (remaining > 0) this.activeFires.set(id, remaining);
        else this.activeFires.delete(id);
      }
      if (retry && !this.stopped) {
        if (concurrent) {
          // Concurrent runs (both pre-handoff failures and post-handoff deferrals) must not
          // clobber sibling runs' live dispatched/lastStartedAt counters, and must survive a
          // failed save until a later write commits.
          const list = this.deferredConcurrentRetries.get(id) ?? [];
          list.push({
            events: batch.events,
            omitted: batch.omitted,
            firstPendingAt: batch.firstPendingAt,
            endpointId: batch.endpointId,
            refundBudget: handedOff,
            clearPreparing: !handedOff,
          });
          this.deferredConcurrentRetries.set(id, list);
          try {
            await this.mutate(() => undefined);
          } catch (error) {
            this.deps.onError?.('schedule webhook deferred restore failed', { scheduleId: id, error: String(error) });
          }
          if (handedOff) this.arm(id, SCHEDULE_WEBHOOK_LIMITS.retryMs);
        } else {
          this.retries.set(id, batch);
          await this.mutate(() => undefined);
        }
      } else if (!this.stopped && handedOff && !discarded && !this.isCancelledSince(id, cancelGen)) {
        const reached = await this.finalizeMaxRuns(id, batch.endpointId, cancelGen);
        if (reached && !this.stopped && !this.isCancelledSince(id, cancelGen)) {
          try {
            await this.deps.onMaxRunsReached?.(id, reached);
          } catch (error) {
            this.deps.onError?.('schedule webhook maxRuns pause failed', { scheduleId: id, error: String(error) });
          }
        }
        // Capacity just opened up on a concurrent schedule; re-arm immediately if pending events exist.
        if (concurrent) this.arm(id, 0);
      }
    } finally {
      releasePumpLock(retry ? SCHEDULE_WEBHOOK_LIMITS.retryMs : 0);
    }
  }

  /**
   * Commit limitReachedAt and drop pending events only after fire() confirms non-deferred execution,
   * all concurrently budgeted runs have settled, and live schedule/counter state still satisfies maxRuns
   * (protecting against concurrent maxRuns edits, resume/resetDispatched, or deferred retries).
   */
  private async finalizeMaxRuns(
    id: string,
    endpointId: string | undefined,
    cancelGen: number,
  ): Promise<{ maxRuns: number; dispatched: number } | null> {
    if ((this.activeFires.get(id) ?? 0) > 0) return null;
    const latest = await this.deps.getSchedule(id);
    const initialMaxRuns = latest?.webhookTrigger?.maxRuns;
    const pendingRefunds = (this.deferredConcurrentRetries.get(id) ?? []).filter(item => item.refundBudget).length;
    if (
      this.stopped
      || this.isCancelledSince(id, cancelGen)
      || (this.activeFires.get(id) ?? 0) > 0
      || !latest
      || latest.status !== 'active'
      || latest.webhookTrigger?.endpointId !== endpointId
      || initialMaxRuns === undefined
      || (this.state.endpoints[id]?.dispatched ?? 0) - pendingRefunds < initialMaxRuns
    ) {
      return null;
    }
    return this.mutate(async state => {
      const current = state.endpoints[id];
      if (
        this.stopped
        || this.isCancelledSince(id, cancelGen)
        || (this.activeFires.get(id) ?? 0) > 0
        || !current
        || current.endpointId !== endpointId
      ) return null;
      const refreshed = await this.deps.getSchedule(id);
      const maxRuns = refreshed?.webhookTrigger?.maxRuns;
      if (
        !refreshed
        || refreshed.status !== 'active'
        || refreshed.webhookTrigger?.endpointId !== endpointId
        || maxRuns === undefined
        || (current.dispatched ?? 0) < maxRuns
      ) {
        return null;
      }
      current.limitReachedAt = this.deps.now();
      this.discardPending(current);
      return { maxRuns, dispatched: current.dispatched! };
    });
  }

  private discardPending(endpoint: ScheduleWebhookEndpointState): void {
    endpoint.ignored += endpoint.pending.length + endpoint.omitted
      + (endpoint.preparing?.events.length ?? 0) + (endpoint.preparing?.omitted ?? 0);
    endpoint.pending = [];
    endpoint.omitted = 0;
    endpoint.firstPendingAt = undefined;
    endpoint.preparing = undefined;
  }

  private restorePreparing(endpoint: ScheduleWebhookEndpointState): void {
    const batch = endpoint.preparing;
    if (!batch) return;
    endpoint.pending = [...batch.events, ...endpoint.pending];
    endpoint.omitted += batch.omitted;
    endpoint.firstPendingAt = batch.firstPendingAt ?? endpoint.firstPendingAt;
    endpoint.preparing = undefined;
    this.capPending(endpoint);
  }
}
