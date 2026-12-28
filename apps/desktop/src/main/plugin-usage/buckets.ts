import { randomUUID } from 'node:crypto';
import {
  PLUGIN_USAGE_BATCH_FORMAT, PLUGIN_USAGE_BATCH_MAX_ITEMS, PLUGIN_USAGE_BUCKET_FORMAT,
  PLUGIN_USAGE_BUCKET_FORMAT_V3, PLUGIN_USAGE_BUCKET_MAX_COUNT, PLUGIN_USAGE_BUCKET_MS,
  PLUGIN_USAGE_REJECTION_CODES, type PluginUsageBatch, type PluginUsageBatchAck, type PluginUsageBatchItem,
  type PluginUsageBucket, type PluginUsageBucketAck, type PluginUsageBucketFormat, type PluginUsageBucketV2,
  type PluginCallKind, type PluginCallPurpose, type PluginUsageBucketV3, type PluginUsageSource,
} from '@cindy/plugin-protocol';
import type { PluginUsageReportTarget } from '../../shared/pluginUsage.js';
import {
  earlierReceipt, FrozenUsagePacket, PluginUsageSendScheduler, receiptBackoff, receiptError, receiptGuard,
  receiptTime, remainingReceiptMs, takeReceiptBatch, type ReceiptRow, type ReceiptTime, type UsageGuard,
} from './sendScheduler.js';

const SEGMENT_MS = 30_000;
const SCHEDULE_STEPS = [30_000, 120_000, PLUGIN_USAGE_BUCKET_MS];
type SettleOutcome = (failed?: 0 | 1) => void;
type SendContext = [target: PluginUsageReportTarget, signal: AbortSignal, guard: UsageGuard];

export interface PluginUsageBucketEncoding {
  format: PluginUsageBucketFormat;
  failedCount?: boolean;
  batch?: boolean;
}

type IncrementItem = PluginUsageBucketV3 & Pick<PluginUsageBatchItem, 'pluginId' | 'firstAt'>;
type Increment = ReceiptRow<IncrementItem> & { subject: string; target: PluginUsageReportTarget; bytes: number };
type Group = {
  key: string; windowEnd: number;
  root: string; open: Map<string, Increment>; bytes: number; readyAt: number; nextAt: number;
  lastArrival: number; level: number; probing?: AbortController; probeFailures: number; probeAfter: number; expiryJob: object;
};
type Observation = { subject: string; deadline: number; expire(): void };
type BatchItem = PluginUsageBucket | PluginUsageBatchItem;

export class PluginUsageBuckets {
  private readonly scheduler: PluginUsageSendScheduler;
  private readonly groups = new Map<string, Group>();
  private last?: { group: Group; entry: Increment };
  private readonly packets = new Set<FrozenUsagePacket<BatchItem>>();
  private readonly packetSubjects = new WeakMap<BatchItem, Set<string>>();
  private readonly observing = new Set<Observation>();
  private readonly observationJob = {};
  private observationAt = Infinity;
  private windowDeadline = 0;
  private generation = 0;
  private currentScope: string | null = null;
  private stopped = false;

  constructor(private readonly deps: {
    scope(): string | null;
    scheduler?: PluginUsageSendScheduler;
    fixedBucketWindow?: boolean;
    resolveEncoding?(...context: SendContext): Promise<PluginUsageBucketEncoding>;
    send(target: PluginUsageReportTarget, rows: PluginUsageBucket[], signal: AbortSignal, guard: UsageGuard,
      format?: PluginUsageBucketFormat): Promise<PluginUsageBucketAck>;
    sendBatch?(target: PluginUsageReportTarget, batch: PluginUsageBatch, signal: AbortSignal, guard: UsageGuard): Promise<PluginUsageBatchAck>;
    jitter?: () => number;
  }) {
    this.scheduler = deps.scheduler ?? new PluginUsageSendScheduler();
  }

  admit(): number | null {
    const scope = this.stopped ? null : this.deps.scope();
    if (scope !== this.currentScope) {
      this.invalidate();
      this.currentScope = scope;
    }
    return scope === null ? null : this.generation;
  }

  add(admission: number | null, subject: string, target: PluginUsageReportTarget, releaseId: string, occurredAt: number,
    kind: PluginCallKind = 'tool', source: PluginUsageSource = 'unspecified', failed?: 0 | 1,
    onOutcomeDeadline?: () => void, purpose: PluginCallPurpose = 'functional',
    projection?: PluginUsageBucketV3['projection'], time = receiptTime(occurredAt)): SettleOutcome | undefined {
    if (admission === null || this.admit() !== admission || remainingReceiptMs(time) < 0) return;
    if (this.deps.fixedBucketWindow && this.windowDeadline <= performance.now()) {
      this.windowDeadline = performance.now() + PLUGIN_USAGE_BUCKET_MS + this.jitter(PLUGIN_USAGE_BUCKET_MS);
    }
    const windowEnd = this.windowDeadline;
    if (!onOutcomeDeadline || this.observing.size >= 4096) {
      this.increment(subject, target, releaseId, time, kind, source, failed, windowEnd, purpose, projection);
      return;
    }
    const settle: SettleOutcome = outcome => {
      if (this.admit() === admission) this.increment(subject, target, releaseId, time, kind, source, outcome, windowEnd, purpose, projection);
    };
    const deadline = windowEnd || time.monotonic + PLUGIN_USAGE_BUCKET_MS + this.jitter(PLUGIN_USAGE_BUCKET_MS);
    const observation: Observation = { subject, deadline, expire: () => {
      if (this.observing.delete(observation)) settle();
      onOutcomeDeadline();
    } };
    this.observing.add(observation);
    this.scheduleObservations(deadline);
    return outcome => {
      if (!this.observing.delete(observation)) return;
      settle(performance.now() < deadline ? outcome : undefined);
      if (!this.observing.size) this.cancelObservations();
    };
  }

  private jitter(delay: number): number {
    return this.deps.jitter?.() ?? Math.floor(Math.random() * Math.min(delay / 10, 30_000));
  }

  private scheduleObservations(at: number): void {
    if (at >= this.observationAt) return;
    this.observationAt = at;
    this.scheduler.schedule(this.observationJob, { at, run: () => {
      this.observationAt = Infinity;
      const now = performance.now();
      for (const item of this.observing) {
        if (item.deadline <= now) item.expire();
        else this.scheduleObservations(item.deadline);
      }
    } });
  }

  private cancelObservations(): void {
    this.scheduler.cancel(this.observationJob);
    this.observationAt = Infinity;
  }

  private increment(subject: string, target: PluginUsageReportTarget, releaseId: string, time: ReceiptTime, kind: PluginCallKind,
    source: PluginUsageSource, failed: 0 | 1 | undefined, windowEnd: number,
    purpose: PluginCallPurpose, projection?: PluginUsageBucketV3['projection']): void {
    const remaining = remainingReceiptMs(time);
    if (remaining < 0) return;
    const previous = this.last?.entry;
    const segment = Math.floor(time.wall / SEGMENT_MS);
    let group: Group;
    let current: Increment | undefined;
    let key: string;
    if (this.last && previous && this.last.group.windowEnd === windowEnd && previous.subject === subject &&
        previous.target.ownerId === target.ownerId && previous.target.serverRoot === target.serverRoot &&
        previous.target.scope === target.scope && previous.target.organizationId === target.organizationId &&
        previous.item.pluginId === target.pluginId && previous.item.releaseId === releaseId &&
        previous.item.kind === kind && previous.item.source === source &&
        previous.item.purpose === purpose && previous.item.projection === projection &&
        (previous.item.failedCount !== undefined) === (failed !== undefined) &&
        Math.floor(previous.time.wall / SEGMENT_MS) === segment) {
      group = this.last.group;
      current = previous;
    } else {
      const groupKey = JSON.stringify([target.ownerId, target.serverRoot, target.scope, target.organizationId, windowEnd]);
      group = this.groups.get(groupKey) ?? { key: groupKey, windowEnd, root: target.serverRoot, open: new Map(), bytes: 0,
        readyAt: Infinity, nextAt: windowEnd, lastArrival: -Infinity, level: 0, probeFailures: 0, probeAfter: 0, expiryJob: {} };
      key = JSON.stringify([subject, target.pluginId, releaseId, kind, source, failed !== undefined, segment, purpose, projection]);
      current = group.open.get(key);
    }
    const now = performance.now();
    if (!windowEnd && now - group.lastArrival >= PLUGIN_USAGE_BUCKET_MS) {
      group.level = 0;
      group.nextAt = now + 2000 + this.jitter(2000);
    }
    group.lastArrival = now;
    if (current) {
      if (current.item.count < PLUGIN_USAGE_BUCKET_MAX_COUNT) {
        current.item.count++;
        if (failed !== undefined) current.item.failedCount = (current.item.failedCount ?? 0) + failed;
        if (time.wall < current.time.wall) current.item.firstAt = new Date(time.wall).toISOString();
        const oldest = earlierReceipt(current.time, time);
        if (oldest !== current.time) this.scheduleExpiry(group, oldest);
        current.time = oldest;
      }
    } else {
      const bucketStart = new Date(Math.floor(time.wall / PLUGIN_USAGE_BUCKET_MS) * PLUGIN_USAGE_BUCKET_MS).toISOString();
      const item: IncrementItem = { eventId: randomUUID(), pluginId: target.pluginId,
        releaseId, bucketStart, kind, source, purpose, count: 1, firstAt: new Date(time.wall).toISOString(),
        ...(projection ? { projection } : {}),
        ...(failed === undefined ? {} : { failedCount: failed }) };
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 24;
      const release = this.scheduler.reserve(bytes);
      if (!release) return;
      if (!group.open.size) this.groups.set(group.key, group);
      current = { item, target, subject, time, bytes, release };
      group.open.set(key!, current);
      group.bytes += bytes;
      this.scheduleExpiry(group, time);
    }
    if (current !== previous) this.last = { group, entry: current };
    const urgent = group.open.size >= PLUGIN_USAGE_BATCH_MAX_ITEMS || group.bytes >= 60 * 1024 || remaining <= 60_000;
    this.schedule(group, urgent ? now : group.nextAt);
  }

  private scheduleExpiry(group: Group, time: ReceiptTime): void {
    this.scheduler.scheduleExpiry(group.expiryJob, time, () => {
      this.expire(group);
      for (const entry of group.open.values()) this.scheduleExpiry(group, entry.time);
    });
  }

  private schedule(group: Group, at: number): void {
    at = Math.max(at, group.probeAfter, group.windowEnd);
    if (!group.open.size || group.probing || at >= group.readyAt) return;
    group.readyAt = at;
    this.scheduler.schedule(group, { root: group.root, mode: 'usage', at, run: () => this.drain(group) });
  }

  private remove(group: Group, key: string, entry: Increment, release: boolean): void {
    if (this.last?.entry === entry) this.last = undefined;
    group.open.delete(key);
    group.bytes -= entry.bytes;
    if (release) entry.release();
    if (!group.open.size) {
      this.scheduler.cancel(group.expiryJob);
      if (group.windowEnd) this.groups.delete(group.key);
    }
  }

  private expire(group: Group): void {
    for (const [key, entry] of group.open) {
      if (remainingReceiptMs(entry.time) < 0) this.remove(group, key, entry, true);
    }
  }

  private async drain(group: Group): Promise<void> {
    group.readyAt = Infinity;
    const admission = this.admit();
    if (admission === null) return;
    this.expire(group);
    const first = group.open.values().next().value;
    if (!first) return;
    const controller = new AbortController();
    group.probing = controller;
    const check = () => {
      if (this.admit() !== admission) throw new Error('Plugin usage reporting scope changed');
    };
    const guard = receiptGuard(() => { check(); controller.signal.throwIfAborted(); }, () => remainingReceiptMs(first.time));
    let encoding: PluginUsageBucketEncoding;
    try {
      guard();
      encoding = await this.deps.resolveEncoding?.(first.target, controller.signal, guard) ?? { format: PLUGIN_USAGE_BUCKET_FORMAT };
      guard();
      group.probeFailures = 0;
      group.probeAfter = 0;
    } catch (error) {
      if (controller.signal.aborted || this.admit() !== admission) return;
      const { permanent, retryAt } = receiptError(error);
      if (permanent) {
        for (const [key, row] of group.open) this.remove(group, key, row, true);
      } else {
        const delay = receiptBackoff(group.probeFailures++);
        if (retryAt !== undefined || (error as { statusCode?: number } | null)?.statusCode === 429) {
          this.scheduler.pause(group.root, delay, retryAt);
        }
        group.probeAfter = performance.now() + delay;
      }
      return;
    } finally {
      group.probing = undefined;
      if (group.probeAfter) this.schedule(group, group.probeAfter);
      else if (controller.signal.aborted && this.admit() === admission) this.schedule(group, group.nextAt);
    }
    this.expire(group);
    const v3 = encoding.format === PLUGIN_USAGE_BUCKET_FORMAT_V3;
    const batch = !v3 && encoding.batch === true && !!this.deps.sendBatch;
    const legacy = !batch && encoding.format === PLUGIN_USAGE_BUCKET_FORMAT;
    const projected = new Map<string, {
      row: ReceiptRow<BatchItem>; increments: [string, Increment][]; subjects: Set<string>;
    }>();
    for (const [key, entry] of group.open) {
      const { eventId, releaseId, bucketStart, kind, count, failedCount, firstAt, pluginId, purpose, projection } = entry.item;
      if (!batch && pluginId !== first.target.pluginId) continue;
      const supportsOutcome = kind === 'tool' || kind === 'execution';
      if (!v3 && (projection === 'market' || kind === 'interaction' || (legacy && !supportsOutcome))) {
        this.remove(group, key, entry, true);
        continue;
      }
      const source = batch && kind === 'tool' ? 'unspecified' : entry.item.source;
      const withFailures = failedCount !== undefined && (v3 || (!legacy && encoding.failedCount && supportsOutcome));
      const bucketKey = JSON.stringify([pluginId, releaseId, bucketStart, legacy ? null : [kind, source, !!withFailures],
        v3 ? purpose : null, v3 ? projection : null]);
      const prior = projected.get(bucketKey);
      if (prior && prior.row.item.count + count <= PLUGIN_USAGE_BUCKET_MAX_COUNT) {
        prior.row.item.count += count;
        if (batch && entry.time.wall < prior.row.time.wall) (prior.row.item as PluginUsageBatchItem).firstAt = firstAt;
        prior.row.time = earlierReceipt(prior.row.time, entry.time);
        if (withFailures) {
          const priorItem = prior.row.item as PluginUsageBucketV2;
          priorItem.failedCount = (priorItem.failedCount ?? 0) + failedCount;
        }
        prior.increments.push([key, entry]);
        prior.subjects.add(entry.subject);
        continue;
      }
      if (projected.size >= PLUGIN_USAGE_BATCH_MAX_ITEMS) continue;
      const item = { eventId, releaseId, bucketStart, count, ...(legacy ? {} : { kind, source }),
        ...(v3 ? { purpose, ...(projection ? { projection } : {}) } : {}),
        ...(batch ? { pluginId, firstAt } : {}),
        ...(withFailures ? { failedCount } : {}) };
      const row = { item, time: entry.time, release: entry.release };
      projected.set(prior ? eventId : bucketKey, { row, increments: [[key, entry]], subjects: new Set([entry.subject]) });
    }
    const selected = takeReceiptBatch(projected.values(), value => value.row.item, batch
      ? { format: PLUGIN_USAGE_BATCH_FORMAT, family: 'usage', items: [] } : { format: encoding.format, buckets: [] });
    for (const { row, increments, subjects } of selected) {
      this.packetSubjects.set(row.item, subjects);
      increments.forEach(([key, entry], index) => this.remove(group, key, entry, index > 0));
    }
    if (!selected.length && projected.size) {
      const [key, entry] = projected.values().next().value!.increments[0]!;
      this.remove(group, key, entry, true);
    }
    const now = performance.now();
    if (!group.open.size && !group.windowEnd) {
      const delay = SCHEDULE_STEPS[Math.min(group.level++, SCHEDULE_STEPS.length - 1)]!;
      group.nextAt = now + delay + this.jitter(delay);
    }
    if (!selected.length) { this.schedule(group, now); return; }
    let recheckV3 = false;
    const retryReady = async (signal: AbortSignal, guard: UsageGuard) => {
      if (!recheckV3) return true;
      const current = await this.deps.resolveEncoding?.(first.target, signal, guard);
      recheckV3 = current?.format !== PLUGIN_USAGE_BUCKET_FORMAT_V3;
      return !recheckV3;
    };
    const packet = new FrozenUsagePacket<BatchItem>(selected.map(value => value.row), this.scheduler, group.root, 'usage', check,
      async (items, signal, postGuard) => {
        if (batch) {
          const ack = await this.deps.sendBatch!(first.target, {
            format: PLUGIN_USAGE_BATCH_FORMAT, family: 'usage', items: items as PluginUsageBatchItem[],
          }, signal, postGuard);
          return new Set([...ack.accepted, ...ack.duplicate, ...ack.rejected.map(row => row.eventId)]);
        }
        let ack: PluginUsageBucketAck;
        try {
          ack = await this.deps.send(first.target, items, signal, postGuard, encoding.format);
        } catch (error) {
          if (!v3 || (error as { statusCode?: number } | null)?.statusCode !== 400) throw error;
          recheckV3 = true;
          return new Set<string>();
        }
        return new Set([...ack.accepted, ...ack.duplicate, ...ack.rejected.filter(row =>
          (PLUGIN_USAGE_REJECTION_CODES as readonly string[]).includes(row.code))].map(row => row.eventId));
      }, () => { this.packets.delete(packet); }, this.deps.jitter, v3 ? retryReady : undefined);
    this.packets.add(packet);
    this.schedule(group, now);
    await packet.start(true);
  }

  async flush(onlyReady = false): Promise<void> {
    const admission = this.admit();
    if (admission === null) return;
    await this.scheduler.activeUsage;
    if (this.admit() !== admission) return;
    for (const item of this.observing) item.expire();
    this.cancelObservations();
    for (const group of this.groups.values()) {
      while (group.open.size && this.admit() === admission && group.probeAfter <= performance.now()) {
        if (!await this.scheduler.flushUsage(group, onlyReady)) break;
      }
    }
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

  clearSubject(subject: string): void {
    for (const group of this.groups.values()) {
      for (const [key, entry] of group.open) if (entry.subject === subject) this.remove(group, key, entry, true);
      group.probing?.abort();
      this.scheduler.cancel(group);
      group.readyAt = Infinity;
      this.schedule(group, group.nextAt);
    }
    for (const packet of this.packets) packet.clear(row => this.packetSubjects.get(row.item)?.has(subject) === true);
    for (const item of this.observing) if (item.subject === subject) this.observing.delete(item);
    if (!this.observing.size) this.cancelObservations();
  }

  invalidate(): void {
    this.generation++;
    this.windowDeadline = 0;
    this.last = undefined;
    for (const group of this.groups.values()) {
      this.scheduler.cancel(group);
      this.scheduler.cancel(group.expiryJob);
      group.probing?.abort();
      group.open.forEach(entry => entry.release());
      group.open.clear();
    }
    this.groups.clear();
    for (const packet of this.packets) packet.clear(() => true);
    this.observing.clear();
    this.cancelObservations();
  }

  stop(): void {
    this.stopped = true;
    this.invalidate();
  }
}
