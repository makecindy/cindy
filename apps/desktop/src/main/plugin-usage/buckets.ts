import { randomUUID } from 'node:crypto';
import {
  PLUGIN_USAGE_BATCH_MAX_BYTES, PLUGIN_USAGE_BATCH_MAX_ITEMS, PLUGIN_USAGE_BUCKET_FORMAT,
  PLUGIN_USAGE_BUCKET_FORMAT_V3, PLUGIN_USAGE_BUCKET_MAX_COUNT, PLUGIN_USAGE_BUCKET_MS, PLUGIN_USAGE_REJECTION_CODES,
  type PluginUsageBucket, type PluginUsageBucketAck, type PluginUsageBucketFormat, type PluginUsageBucketV3,
  type PluginCallPurpose, type PluginCallKind, type PluginUsageSource,
} from '@cindy/plugin-protocol';
import type { PluginUsageReportTarget } from '../../shared/pluginUsage.js';

const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ format: PLUGIN_USAGE_BUCKET_FORMAT, buckets: [] }));
const DRAIN_INTERVAL_MS = 1_000;
const MAX_BACKOFF_MS = PLUGIN_USAGE_BUCKET_MS;

interface Lane {
  subjectId: string;
  target: PluginUsageReportTarget;
  open: Map<string, PluginUsageBucketV3>;
  pendingOutcomes: Set<() => void>;
  ready: PluginUsageBucketV3[];
  format: PluginUsageBucketFormat;
  sealed: Map<string, PluginUsageBucket>;
  pausedV3?: { retryAt: number; rows: Map<string, PluginUsageBucket> };
}

type SettleOutcome = (failed?: 0 | 1) => void;

export interface PluginUsageBucketEncoding {
  format: PluginUsageBucketFormat;
  failedCount?: boolean;
}

function projectLegacyBuckets(rows: readonly PluginUsageBucketV3[], encoding: PluginUsageBucketEncoding): PluginUsageBucket[] {
  const legacy = encoding.format === PLUGIN_USAGE_BUCKET_FORMAT;
  const buckets: PluginUsageBucket[] = [];
  const byTime = new Map<string, PluginUsageBucket>();
  for (const { eventId, releaseId, bucketStart, count, kind, source, failedCount, projection } of rows) {
    if (projection === 'market' || kind === 'interaction' || (legacy && kind !== 'tool' && kind !== 'execution')) continue;
    if (!legacy && encoding.failedCount) {
      const result = (kind === 'tool' || kind === 'execution') && failedCount !== undefined ? { failedCount } : {};
      buckets.push({ eventId, releaseId, bucketStart, count, ...{ kind, source }, ...result });
      continue;
    }
    const key = legacy ? JSON.stringify([releaseId, bucketStart]) : JSON.stringify([releaseId, bucketStart, kind, source]);
    const prior = byTime.get(key);
    const merged = prior ? Math.min(PLUGIN_USAGE_BUCKET_MAX_COUNT - prior.count, count) : 0;
    if (prior) prior.count += merged;
    if (merged === count) continue;
    const base = { eventId, releaseId, bucketStart, count: count - merged };
    const row = legacy ? base : { ...base, kind, source };
    buckets.push(row);
    byTime.set(key, row);
  }
  return buckets;
}

type SendContext = [target: PluginUsageReportTarget, signal: AbortSignal, guard: () => void];

export class PluginUsageBuckets {
  private readonly lanes = new Map<string, Lane>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flight: { lane: Lane; controller: AbortController } | undefined;
  private generation = 0;
  private currentScope: string | null = null;
  private flushAt = Infinity;
  private backlogAt = Infinity;
  private nextBacklogAt = 0;
  private nextSendAt = 0;
  private failures = 0;
  private stopped = false;
  private draining?: Promise<void>;
  private flushing = false;

  constructor(private readonly deps: {
    scope(): string | null;
    resolveEncoding?(...context: SendContext): Promise<PluginUsageBucketEncoding>;
    send(target: PluginUsageReportTarget, rows: PluginUsageBucket[], signal: AbortSignal, guard: () => void,
      format?: PluginUsageBucketFormat): Promise<PluginUsageBucketAck>;
    jitter?: () => number;
  }) {}

  admit(): number | null {
    const scope = this.stopped ? null : this.deps.scope();
    if (scope !== this.currentScope) {
      this.invalidate();
      this.currentScope = scope;
    }
    return scope === null ? null : this.generation;
  }

  add(admission: number | null, subjectId: string, target: PluginUsageReportTarget, releaseId: string, occurredAt: number,
    kind: PluginCallKind = 'tool', source: PluginUsageSource = 'unspecified', failed?: 0 | 1,
    onOutcomeDeadline?: () => void, purpose: PluginCallPurpose = 'functional',
    projection?: PluginUsageBucketV3['projection']): SettleOutcome | undefined {
    if (admission === null || this.admit() !== admission) return;
    const laneKey = JSON.stringify([subjectId, target]);
    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = { subjectId, target, open: new Map(), pendingOutcomes: new Set(), ready: [],
        format: PLUGIN_USAGE_BUCKET_FORMAT, sealed: new Map() };
      this.lanes.set(laneKey, lane);
    }
    const bucketStart = new Date(Math.floor(occurredAt / PLUGIN_USAGE_BUCKET_MS) * PLUGIN_USAGE_BUCKET_MS).toISOString();
    let settle: SettleOutcome | undefined;
    if (onOutcomeDeadline) {
      const openLane = lane;
      const expire = () => {
        finish();
        onOutcomeDeadline();
      };
      const finish: SettleOutcome = value => {
        if (!openLane.pendingOutcomes.delete(expire)) return;
        const observed = value !== undefined && performance.now() < this.flushAt ? value : undefined;
        this.increment(openLane, releaseId, bucketStart, kind, source, purpose, observed, projection);
      };
      openLane.pendingOutcomes.add(expire);
      settle = finish;
    } else this.increment(lane, releaseId, bucketStart, kind, source, purpose, failed, projection);
    if (this.flushAt === Infinity) {
      this.flushAt = performance.now() + PLUGIN_USAGE_BUCKET_MS + (this.deps.jitter?.() ?? Math.floor(Math.random() * 30_000));
    }
    this.schedule();
    return settle;
  }

  private increment(lane: Lane, releaseId: string, bucketStart: string, kind: PluginCallKind,
    source: PluginUsageSource, purpose: PluginCallPurpose, failed?: 0 | 1, projection?: PluginUsageBucketV3['projection']): void {
    const key = JSON.stringify([releaseId, bucketStart, kind, source, purpose, failed !== undefined, projection]);
    const wasEmpty = !lane.open.size;
    const pending = lane.open.get(key);
    if (pending?.count === PLUGIN_USAGE_BUCKET_MAX_COUNT) lane.ready.push(pending);
    if (pending && pending.count < PLUGIN_USAGE_BUCKET_MAX_COUNT) {
      pending.count++;
      if (failed !== undefined) pending.failedCount = (pending.failedCount ?? 0) + failed;
    } else lane.open.set(key, { eventId: randomUUID(), releaseId, bucketStart, count: 1, kind, source, purpose,
      ...(projection ? { projection } : {}),
      ...(failed !== undefined ? { failedCount: failed } : {}) });
    if (wasEmpty && this.deps.resolveEncoding && this.lanes.size > 1 && this.backlogAt === Infinity &&
        this.flushAt > performance.now() && [...this.lanes.values()].some(other => other !== lane && other.open.size)) {
      this.backlogAt = Math.max(this.nextBacklogAt, performance.now() + DRAIN_INTERVAL_MS);
      clearTimeout(this.timer);
      this.timer = undefined;
      this.schedule();
    }
  }

  invalidate(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flight?.controller.abort();
    this.lanes.clear();
    this.flushAt = Infinity;
    this.backlogAt = Infinity;
    this.nextBacklogAt = 0;
    this.nextSendAt = 0;
    this.failures = 0;
  }

  clearSubject(subjectId: string): void {
    for (const [key, lane] of this.lanes) {
      if (lane.subjectId === subjectId) this.lanes.delete(key);
    }
    if (this.flight?.lane.subjectId === subjectId) this.flight.controller.abort();
    if (!this.lanes.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.flushAt = this.backlogAt = Infinity;
    }
  }

  stop(): void {
    this.stopped = true;
    this.invalidate();
  }

  private schedule(): void {
    if (this.flushing || this.flight || this.timer || !this.lanes.size) return;
    let due = Math.min(this.flushAt, this.backlogAt);
    for (const lane of this.lanes.values()) {
      if (lane.sealed.size || lane.ready.length) { due = 0; break; }
      if (lane.pausedV3) due = Math.min(due, lane.pausedV3.retryAt);
    }
    const runAt = Math.max(this.nextSendAt, due);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.draining = this.drain().finally(() => { this.draining = undefined; });
    }, Math.max(0, Math.min(runAt - performance.now(), 2_147_483_647)));
    this.timer.unref?.();
  }

  async flushOnExit(): Promise<void> {
    if (this.stopped) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.flush(true),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 250); }),
      ]);
    } finally {
      clearTimeout(timer);
      this.stop();
    }
  }

  async flush(onlyReady = false): Promise<void> {
    await this.draining;
    const admission = this.admit();
    if (admission === null || this.failures || this.flushing) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flushing = true;
    try {
      while (this.lanes.size && !this.failures && this.admit() === admission) {
        if (![...this.lanes.values()].some(lane => lane.ready.length || lane.open.size || lane.sealed.size ||
            lane.pendingOutcomes.size || (lane.pausedV3 && lane.pausedV3.retryAt <= performance.now()))) break;
        const delay = Math.ceil(this.nextSendAt - performance.now());
        if (delay > 0) {
          if (onlyReady) break;
          await new Promise<void>(resolve => setTimeout(resolve, delay).unref?.());
          continue;
        }
        this.flushAt = 0;
        await this.drain();
      }
    } finally {
      this.flushing = false;
      this.schedule();
    }
  }

  private async drain(): Promise<void> {
    const admission = this.admit();
    if (admission === null) return;
    const now = performance.now();
    const due = now >= this.flushAt;
    if (due || now >= this.backlogAt) {
      if (!due) this.nextBacklogAt = now + 60_000;
      this.backlogAt = Infinity;
      for (const lane of this.lanes.values()) {
        if (due) for (const expire of lane.pendingOutcomes) expire();
        for (const row of lane.open.values()) lane.ready.push(row);
        lane.open.clear();
      }
      if (due) this.flushAt = Infinity;
    }
    if (now < this.nextSendAt) { this.schedule(); return; }
    const lane = [...this.lanes.values()].find(item => item.sealed.size || item.ready.length ||
      (item.pausedV3 && item.pausedV3.retryAt <= now));
    if (!lane) { this.schedule(); return; }
    const controller = new AbortController();
    const key = JSON.stringify([lane.subjectId, lane.target]);
    this.flight = { lane, controller };
    const guard = () => {
      if (this.admit() !== admission) throw new Error('Plugin usage reporting scope changed');
      controller.signal.throwIfAborted();
    };
    let retryAt = 0;
    let retry = false;
    try {
      if (!lane.sealed.size) {
        const encoding: PluginUsageBucketEncoding = this.deps.resolveEncoding
          ? await this.deps.resolveEncoding(lane.target, controller.signal, guard)
          : { format: PLUGIN_USAGE_BUCKET_FORMAT };
        guard();
        lane.format = encoding.format;
        if (lane.pausedV3 && lane.pausedV3.retryAt <= now) {
          if (encoding.format === PLUGIN_USAGE_BUCKET_FORMAT_V3) {
            lane.sealed = lane.pausedV3.rows;
            lane.pausedV3 = undefined;
          } else lane.pausedV3.retryAt = now + MAX_BACKOFF_MS;
        }
        if (encoding.format !== PLUGIN_USAGE_BUCKET_FORMAT_V3) {
          for (const bucket of projectLegacyBuckets(lane.ready.splice(0), encoding)) lane.sealed.set(bucket.eventId, bucket);
        }
      }
      const rows: PluginUsageBucket[] = [];
      let bytes = ENVELOPE_BYTES;
      const freshV3 = lane.format === PLUGIN_USAGE_BUCKET_FORMAT_V3 && !lane.sealed.size;
      for (const row of freshV3 ? lane.ready : lane.sealed.values()) {
        const addedBytes = Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
        if (rows.length === PLUGIN_USAGE_BATCH_MAX_ITEMS || bytes + addedBytes > PLUGIN_USAGE_BATCH_MAX_BYTES) break;
        rows.push(row);
        bytes += addedBytes;
      }
      if (!rows.length) {
        retry = lane.sealed.size > 0;
        return;
      }
      if (freshV3) {
        lane.ready.splice(0, rows.length);
        for (const row of rows) lane.sealed.set(row.eventId, row);
      }
      const ack = await this.deps.send(lane.target, rows, controller.signal, guard, lane.format);
      guard();
      const confirmed = new Set([...ack.accepted, ...ack.duplicate].map(row => row.eventId));
      for (const row of ack.rejected) {
        if ((PLUGIN_USAGE_REJECTION_CODES as readonly string[]).includes(row.code)) confirmed.add(row.eventId);
      }
      for (const id of confirmed) lane.sealed.delete(id);
      retry = confirmed.size < rows.length;
    } catch (error) {
      if (lane.format === PLUGIN_USAGE_BUCKET_FORMAT_V3 && lane.sealed.size &&
          (error as { statusCode?: number } | null)?.statusCode === 400) {
        if (!lane.pausedV3) lane.pausedV3 = { retryAt: performance.now() + 60_000, rows: lane.sealed };
        else for (const [id, row] of lane.sealed) lane.pausedV3.rows.set(id, row);
        lane.sealed = new Map();
      } else retry = true;
      const deadline = (error as { retryAt?: unknown } | null)?.retryAt;
      if (typeof deadline === 'number' && Number.isFinite(deadline)) retryAt = deadline;
    } finally {
      this.flight = undefined;
      if (this.admit() === admission && this.lanes.get(key) === lane) {
        this.lanes.delete(key);
        if (lane.open.size || lane.pendingOutcomes.size || lane.sealed.size || lane.ready.length || lane.pausedV3) this.lanes.set(key, lane);
        if (!this.lanes.size) this.flushAt = this.backlogAt = Infinity;
        this.failures = retry ? Math.min(this.failures + 1, 5) : 0;
        const pause = retry ? Math.min(30_000 * 2 ** this.failures, MAX_BACKOFF_MS) : DRAIN_INTERVAL_MS;
        this.nextSendAt = performance.now() + Math.max(pause, retryAt - Date.now());
      }
      this.schedule();
    }
  }
}
