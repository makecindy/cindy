import { MAX_WEBHOOK_COOLDOWN_MS, type Schedule, type ScheduleWebhookEvent } from './types.js';
import {
  pluginEventMatches,
  pluginEventSourceId,
  pluginPublishedEventMatches,
  toPluginWebhookEvent,
  type PluginPublishedEvent,
} from './plugin-events.js';
import { isManagedWebhookSource } from './webhook-formats.js';

export const SCHEDULE_WEBHOOK_LIMITS = {
  debounceMs: 15_000,
  minGapMs: 5 * 60_000,
  pluginMinGapMs: 15_000,
  retryMs: 30_000,
  batchEvents: 20,
  receiptsPerSchedule: 2_000,
  receiptTtlMs: 24 * 60 * 60_000,
} as const;

export interface ScheduleWebhookEndpointState {
  endpointId?: string;
  pending: ScheduleWebhookEvent[];
  preparing?: { events: ScheduleWebhookEvent[]; omitted: number; firstPendingAt?: number };
  dispatching?: RetryBatch & { runId: string };
  omitted: number;
  firstPendingAt?: number;
  lastStartedAt?: number;
  lastReceivedAt?: number;
  received: number;
  ignored: number;
  dispatched?: number;
  limitReachedAt?: number;
  receipts: Record<string, number>;
}

export interface ScheduleWebhookQueueState {
  port?: number;
  openedAt?: number;
  endpoints: Record<string, ScheduleWebhookEndpointState>;
}

type RetryBatch = NonNullable<ScheduleWebhookEndpointState['preparing']> & {
  endpointId?: string;
  previousStartedAt?: number;
  handoff?: { startedAt: number; dispatched: number; previousStartedAt?: number; previousDispatched?: number };
};

export interface ScheduleWebhookQueueDeps {
  load(): Promise<ScheduleWebhookQueueState>;
  save(state: ScheduleWebhookQueueState): Promise<void>;
  getSchedule(id: string): Promise<Schedule | null>;
  isBusy(id: string): boolean;
  fire(id: string, batch: { events: ScheduleWebhookEvent[]; omitted: number }, onRunCreated: (runId?: string) => Promise<void>): Promise<{ deferred?: boolean }>;
  runStarted?(id: string, runId: string): Promise<boolean>;
  skipBacklog?(id: string): Promise<void>;
  onMaxRunsReached?(id: string, info: { maxRuns: number; dispatched: number }): void | Promise<void>;
  now(): number;
  onError?(message: string, detail: Record<string, unknown>): void;
}

export type ScheduleWebhookAcceptResult = 'queued' | 'duplicate' | 'ignored' | 'filtered';

const emptyEndpoint = (): ScheduleWebhookEndpointState => ({ pending: [], omitted: 0, received: 0, ignored: 0, receipts: {} });

export function scheduleWebhookEventMatches(allowed: readonly string[] | undefined, event: Pick<ScheduleWebhookEvent, 'event' | 'action'>): boolean {
  if (!allowed?.length) return true;
  return allowed.includes(event.event) || (event.action !== undefined && allowed.includes(`${event.event}.${event.action}`));
}

function matchesTrigger(trigger: Schedule['webhookTrigger'], event: ScheduleWebhookEvent): boolean {
  const source = trigger?.source;
  if (source?.preset === 'plugin') return pluginEventMatches(source.sources, event);
  if (event.source !== undefined) return false;
  if (!scheduleWebhookEventMatches(trigger?.events, event)) return false;
  if (source?.preset === 'github-app') {
    return source.repositories.some(repo => repo.toLowerCase() === event.repository?.toLowerCase())
      && (source.number === undefined || event.number === source.number);
  }
  if (source && 'number' in source && source.number !== undefined) {
    return event.number === source.number && event.repository?.toLowerCase() === source.repository;
  }
  return true;
}

function isPluginBatch(endpoint: ScheduleWebhookEndpointState, retry?: RetryBatch): boolean {
  const events = retry?.events ?? endpoint.preparing?.events ?? endpoint.pending;
  return events.some((event) => typeof event.source === 'string' && event.source.startsWith('plugin:'));
}

function cooldownEndsAt(schedule: Schedule, lastStartedAt: number | undefined, pluginBatch: boolean): number {
  if (lastStartedAt === undefined) return 0;
  const trigger = schedule.webhookTrigger;
  const cooldownMs = pluginBatch
    ? SCHEDULE_WEBHOOK_LIMITS.pluginMinGapMs
    : (isManagedWebhookSource(trigger?.source) ? undefined : trigger?.cooldownMs) ?? SCHEDULE_WEBHOOK_LIMITS.minGapMs;
  return lastStartedAt + cooldownMs;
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

export class ScheduleWebhookQueue {
  private state: ScheduleWebhookQueueState = { endpoints: {} };
  private readonly timers = new Map<string, { handle: ReturnType<typeof setTimeout>; retryAt: number; endpointId?: string }>();
  private readonly rearmOnFinish = new Set<string>();
  private readonly running = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly retries = new Map<string, RetryBatch>();
  private writes: Promise<unknown> = Promise.resolve();
  private stopped = true;

  constructor(private readonly deps: ScheduleWebhookQueueDeps) {}

  async start(): Promise<void> {
    this.state = await this.deps.load();
    if (this.deps.skipBacklog && this.state.openedAt === undefined) {
      await this.mutate(state => { state.openedAt = this.deps.now(); });
    }
    this.stopped = false;
    for (const id of Object.keys(this.state.endpoints)) this.arm(id);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer.handle);
    this.timers.clear();
    this.rearmOnFinish.clear();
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

  touch(id: string): void {
    (this.state.endpoints[id] ??= emptyEndpoint()).lastReceivedAt = this.deps.now();
  }

  async accept(id: string, event: ScheduleWebhookEvent): Promise<ScheduleWebhookAcceptResult> {
    return (await this.acceptBatch(id, [event]))[0]!;
  }

  async acceptPlugin(
    id: string,
    plugin: string,
    published: PluginPublishedEvent,
    expectedEndpointId?: string,
    assertBeforeAccept?: () => void,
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
    }, assertBeforeAccept);
    if (result === 'queued') this.arm(id);
    return result;
  }

  async acceptBatch(id: string, events: ScheduleWebhookEvent[], omitted = 0, expectedEndpointId?: string): Promise<ScheduleWebhookAcceptResult[]> {
    if (this.stopped) throw new Error('schedule webhook queue is stopped');
    const results = await this.mutate(async state => {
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

  async forget(id: string): Promise<void> {
    if (this.running.has(id)) this.cancelled.add(id);
    if (!this.state.endpoints[id]) return;
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer.handle);
    this.timers.delete(id);
    await this.mutate(state => { delete state.endpoints[id]; });
    this.retries.delete(id);
  }

  async discardQueued(id: string): Promise<void> {
    if (this.running.has(id)) this.cancelled.add(id);
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer.handle);
    this.timers.delete(id);
    this.retries.delete(id);
    if (!this.state.endpoints[id]) return;
    await this.mutate(state => {
      const endpoint = state.endpoints[id];
      if (!endpoint) return;
      this.discardPending(endpoint);
    });
  }

  async resetDispatched(id: string): Promise<void> {
    const endpoint = this.state.endpoints[id];
    if (!endpoint && !this.running.has(id)) return;
    if (!this.running.has(id) && (endpoint?.dispatched ?? 0) === 0 && endpoint?.limitReachedAt === undefined) return;
    await this.mutate(state => {
      const current = state.endpoints[id];
      if (!current) return;
      current.dispatched = 0;
      current.limitReachedAt = undefined;
    });
  }

  private capPending(endpoint: ScheduleWebhookEndpointState): void {
    const excess = endpoint.pending.length - SCHEDULE_WEBHOOK_LIMITS.batchEvents;
    if (excess <= 0) return;
    endpoint.pending.splice(0, excess);
    endpoint.omitted += excess;
  }

  private pruneReceipts(endpoint: ScheduleWebhookEndpointState, now: number): void {
    const live = Object.entries(endpoint.receipts).filter(([, at]) => now - at < SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs);
    const kept = live.length > SCHEDULE_WEBHOOK_LIMITS.receiptsPerSchedule
      ? live.sort((a, b) => a[1] - b[1]).slice(live.length - SCHEDULE_WEBHOOK_LIMITS.receiptsPerSchedule)
      : live;
    endpoint.receipts = Object.fromEntries(kept);
  }

  private pruneExpiredReceiptsAcrossEndpoints(state: ScheduleWebhookQueueState, now: number): void {
    for (const endpoint of Object.values(state.endpoints)) {
      let hasExpired = false;
      for (const at of Object.values(endpoint.receipts)) {
        if (now - at >= SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs) {
          hasExpired = true;
          break;
        }
      }
      if (!hasExpired) continue;
      const live: Record<string, number> = {};
      for (const [deliveryId, at] of Object.entries(endpoint.receipts)) {
        if (now - at < SCHEDULE_WEBHOOK_LIMITS.receiptTtlMs) live[deliveryId] = at;
      }
      endpoint.receipts = live;
    }
  }

  private mutate<T>(
    change: (state: ScheduleWebhookQueueState) => T | Promise<T>,
    assertBeforeSave?: () => void,
  ): Promise<T> {
    const write = this.writes.catch(() => undefined).then(async () => {
      const snapshot = structuredClone(this.state);
      const retries = [...this.retries];
      for (const [id, batch] of retries) {
        const endpoint = snapshot.endpoints[id];
        if (!endpoint) continue;
        endpoint.dispatching = undefined;
        this.takeBack(endpoint, batch);
      }
      const result = await change(snapshot);
      this.pruneExpiredReceiptsAcrossEndpoints(snapshot, this.deps.now());
      assertBeforeSave?.();
      await this.deps.save(snapshot);
      this.state = snapshot;
      for (const [id, batch] of retries) {
        if (this.retries.get(id) === batch) this.retries.delete(id);
      }
      return result;
    });
    this.writes = write;
    return write;
  }

  rearm(id: string): void {
    if (this.stopped) return;
    if (this.running.has(id)) {
      this.rearmOnFinish.add(id);
      return;
    }
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer.handle);
    this.timers.delete(id);
    this.arm(id, 0, timer?.retryAt);
  }

  private arm(id: string, nextEligibleAt = 0, retryAt = 0): void {
    const endpoint = this.state.endpoints[id];
    if (this.stopped || !endpoint || this.running.has(id)) return;
    const timer = this.timers.get(id);
    if (timer && timer.endpointId === endpoint.endpointId) return;
    if (timer) {
      clearTimeout(timer.handle);
      this.timers.delete(id);
    }
    const retry = this.retries.get(id);
    if (!endpoint.pending.length && !endpoint.preparing && !endpoint.dispatching && !retry) return;
    const now = this.deps.now();
    const firstPendingAt = retry?.firstPendingAt ?? endpoint.preparing?.firstPendingAt ?? endpoint.firstPendingAt ?? now;
    const dueAt = Math.max(firstPendingAt + SCHEDULE_WEBHOOK_LIMITS.debounceMs, nextEligibleAt, retryAt);
    const handle = setTimeout(() => {
      this.timers.delete(id);
      void this.pump(id).catch((error) => {
        this.deps.onError?.('schedule webhook pump failed', { scheduleId: id, error: String(error) });
        this.arm(id, 0, this.deps.now() + SCHEDULE_WEBHOOK_LIMITS.retryMs);
      });
    }, Math.min(MAX_WEBHOOK_COOLDOWN_MS, Math.max(0, dueAt - now)));
    handle.unref?.();
    this.timers.set(id, { handle, retryAt, endpointId: endpoint.endpointId });
  }

  private async pump(id: string): Promise<void> {
    if (this.stopped || this.running.has(id)) return;
    this.running.add(id);
    let retry = true;
    let nextEligibleAt = 0;
    try {
      const schedule = await this.deps.getSchedule(id);
      if (this.stopped) return;
      const endpoint = this.state.endpoints[id];
      const now = this.deps.now();
      const retryBatch = this.retries.get(id);
      if (endpoint && canReceive(schedule, now, endpoint)
        && (!endpoint.endpointId || endpoint.endpointId === schedule.webhookTrigger?.endpointId)) {
        const firstPendingAt = retryBatch?.firstPendingAt ?? endpoint.preparing?.firstPendingAt ?? endpoint.firstPendingAt;
        const lastStartedAt = retryBatch ? retryBatch.previousStartedAt : endpoint.lastStartedAt;
        const dueAt = Math.max(
          firstPendingAt === undefined ? 0 : firstPendingAt + SCHEDULE_WEBHOOK_LIMITS.debounceMs,
          cooldownEndsAt(schedule, lastStartedAt, isPluginBatch(endpoint, retryBatch)),
        );
        if (dueAt > now) {
          nextEligibleAt = dueAt;
          return;
        }
      }
      if (this.deps.isBusy(id)) return;
      const batch: RetryBatch | undefined = await this.mutate(async state => {
        const endpoint = state.endpoints[id];
        if (!endpoint) return;
        endpoint.endpointId ??= schedule?.webhookTrigger?.endpointId;
        this.restorePreparing(endpoint);
        const { dispatching } = endpoint;
        endpoint.dispatching = undefined;
        if (dispatching && await this.deps.runStarted?.(id, dispatching.runId) === false) this.takeBack(endpoint, dispatching);
        if (!canReceive(schedule, this.deps.now(), endpoint) || endpoint.endpointId !== schedule.webhookTrigger?.endpointId) {
          this.discardPending(endpoint);
          return;
        }
        const itemScoped = !!schedule.webhookTrigger?.source && 'number' in schedule.webhookTrigger.source
          && schedule.webhookTrigger.source.number !== undefined;
        if (isManagedWebhookSource(schedule.webhookTrigger?.source) || itemScoped) {
          this.retainPending(endpoint, event => matchesTrigger(schedule.webhookTrigger, event));
        }
        const { openedAt } = state;
        if (this.deps.skipBacklog && openedAt !== undefined
          && this.retainPending(endpoint, event => event.source !== undefined || event.receivedAt >= openedAt)) {
          await this.deps.skipBacklog(id);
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
        };
      });
      if (!batch || this.stopped || this.cancelled.has(id)) return;
      let handedOff = false;
      let discarded = false;
      try {
        const result = await this.deps.fire(id, { events: batch.events, omitted: batch.omitted }, async (runId) => {
          const latest = await this.deps.getSchedule(id);
          const accepted = await this.mutate(state => {
            const current = state.endpoints[id];
            if (this.stopped) throw new Error('webhook batch cancelled before dispatch');
            if (this.cancelled.has(id) || !current?.preparing || current.endpointId !== batch.endpointId) return false;
            if (!canReceive(latest, this.deps.now(), current) || latest.webhookTrigger?.endpointId !== batch.endpointId) {
              current.ignored += current.preparing.events.length + current.preparing.omitted;
              current.preparing = undefined;
              return false;
            }
            const now = this.deps.now();
            const dueAt = cooldownEndsAt(latest, batch.previousStartedAt, isPluginBatch(current));
            if (dueAt > now) {
              nextEligibleAt = dueAt;
              throw new Error('webhook cooldown changed before dispatch');
            }
            const previous = { previousStartedAt: current.lastStartedAt, previousDispatched: current.dispatched };
            current.preparing = undefined;
            current.lastStartedAt = now;
            current.dispatched = (current.dispatched ?? 0) + 1;
            batch.handoff = { startedAt: now, dispatched: current.dispatched, ...previous };
            if (runId && this.deps.runStarted) current.dispatching = { ...batch, runId };
            return true;
          });
          discarded = !accepted || this.cancelled.has(id);
          if (discarded) throw new Error('schedule webhook no longer active before dispatch');
          handedOff = true;
        });
        retry = !discarded && !this.cancelled.has(id) && (Boolean(result.deferred) || !handedOff);
      } catch (error) {
        retry = !discarded && !this.cancelled.has(id) && !handedOff;
        if (!discarded && !nextEligibleAt) this.deps.onError?.('schedule webhook run failed', { scheduleId: id, error: String(error) });
      }
      if (retry && !this.stopped) {
        this.retries.set(id, batch);
        await this.mutate(() => undefined);
      } else if (!this.stopped && handedOff && !discarded && !this.cancelled.has(id)) {
        if (this.state.endpoints[id]?.dispatching) {
          await this.mutate(state => { if (state.endpoints[id]) state.endpoints[id].dispatching = undefined; }).catch(() => undefined);
        }
        const reached = await this.finalizeMaxRuns(id, batch.endpointId);
        if (reached && !this.stopped && !this.cancelled.has(id)) {
          try {
            await this.deps.onMaxRunsReached?.(id, reached);
          } catch (error) {
            this.deps.onError?.('schedule webhook maxRuns pause failed', { scheduleId: id, error: String(error) });
          }
        }
      }
    } finally {
      this.running.delete(id);
      this.cancelled.delete(id);
      const shouldRearm = this.rearmOnFinish.delete(id);
      const retryAt = retry && !nextEligibleAt ? this.deps.now() + SCHEDULE_WEBHOOK_LIMITS.retryMs : 0;
      this.arm(id, shouldRearm ? 0 : nextEligibleAt, retryAt);
    }
  }

  private async finalizeMaxRuns(
    id: string,
    endpointId: string | undefined,
  ): Promise<{ maxRuns: number; dispatched: number } | null> {
    const latest = await this.deps.getSchedule(id);
    const initialMaxRuns = latest?.webhookTrigger?.maxRuns;
    if (
      this.stopped
      || this.cancelled.has(id)
      || !latest
      || latest.status !== 'active'
      || latest.webhookTrigger?.endpointId !== endpointId
      || initialMaxRuns === undefined
      || (this.state.endpoints[id]?.dispatched ?? 0) < initialMaxRuns
    ) {
      return null;
    }
    return this.mutate(async state => {
      const current = state.endpoints[id];
      if (this.stopped || this.cancelled.has(id) || !current || current.endpointId !== endpointId) return null;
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

  private retainPending(endpoint: ScheduleWebhookEndpointState, keep: (event: ScheduleWebhookEvent) => boolean): number {
    const retained = endpoint.pending.filter(keep);
    const dropped = endpoint.pending.length - retained.length;
    endpoint.ignored += dropped;
    endpoint.pending = retained;
    if (!retained.length) {
      endpoint.omitted = 0;
      endpoint.firstPendingAt = undefined;
    }
    return dropped;
  }

  private discardPending(endpoint: ScheduleWebhookEndpointState): void {
    endpoint.ignored += endpoint.pending.length + endpoint.omitted
      + (endpoint.preparing?.events.length ?? 0) + (endpoint.preparing?.omitted ?? 0);
    endpoint.pending = [];
    endpoint.omitted = 0;
    endpoint.firstPendingAt = undefined;
    endpoint.preparing = undefined;
  }

  private takeBack(endpoint: ScheduleWebhookEndpointState, batch: RetryBatch): void {
    if (endpoint.endpointId !== batch.endpointId) return;
    endpoint.preparing ??= batch;
    this.restorePreparing(endpoint);
    const { handoff } = batch;
    if (!handoff) return;
    if (endpoint.lastStartedAt === handoff.startedAt) endpoint.lastStartedAt = handoff.previousStartedAt;
    if (endpoint.dispatched === handoff.dispatched) endpoint.dispatched = handoff.previousDispatched;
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
