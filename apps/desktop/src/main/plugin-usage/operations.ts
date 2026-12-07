import { createHash, randomUUID } from 'node:crypto';
import {
  isValidPluginResourceId,
  PLUGIN_USAGE_BATCH_MAX_BYTES,
  PLUGIN_USAGE_BATCH_MAX_ITEMS,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
  type PluginUsageOperationFact,
  type PluginUsageOperationInput,
  type PluginUsageOperationsAck,
} from '@cindy/plugin-protocol';
import type { PluginUsageIdentity, PluginUsageReportTarget } from '../../shared/pluginUsage.js';
import type { EnabledPluginUsageSample } from './identity.js';

const MAX_PENDING = 4096;
const MAX_BACKOFF_MS = 600_000;
const DAY_MS = 86_400_000;
const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ format: PLUGIN_USAGE_OPERATIONS_FORMAT, events: [] }));

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

interface QueuedEvent {
  event: PluginUsageOperationInput;
  target: PluginUsageReportTarget;
  enabledKey?: string;
  expiresAt: number;
  attempted: boolean;
}

export interface PluginEnabledDayMarks {
  read(day: string): readonly string[];
  remember(day: string, keys: readonly string[], guard: () => void): Promise<void>;
}

type RequestContext = [target: PluginUsageReportTarget, signal: AbortSignal, guard: () => void];

/** Short-lived, owner-bound facts. Retries never reread the live install or change its event. */
export class PluginUsageOperations {
  private readonly pending = new Map<string, QueuedEvent>();
  private readonly pendingEnabled = new Set<string>();
  private readonly acknowledgedEnabled = new Set<string>();
  private day: string | undefined;
  private scope: string | null = null;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flight: AbortController | undefined;
  private failures = 0;
  private nextSendAt = 0;
  private enabledSampleRevision = 0;
  private enabledSample?: { day: number; revision: number };

  constructor(private readonly deps: {
    scope(): string | null;
    target(identity: PluginUsageIdentity): PluginUsageReportTarget | null;
    now(): number;
    dayMarks?: PluginEnabledDayMarks;
    supports(...context: RequestContext): Promise<boolean>;
    send(target: PluginUsageReportTarget, events: PluginUsageOperationInput[], signal: AbortSignal, guard: () => void): Promise<PluginUsageOperationsAck>;
  }) {}

  admit(): number | null {
    const scope = this.deps.scope();
    if (scope !== this.scope) {
      this.invalidate();
      this.scope = scope;
    }
    return scope === null ? null : this.generation;
  }

  record(admission: number, identity: PluginUsageIdentity, fact: PluginUsageOperationFact, at = this.deps.now()): void {
    if (this.admit() !== admission || !identity.releaseId) return;
    const target = this.deps.target(identity);
    if (target) this.add(admission, target, identity.releaseId, at, fact);
  }

  invalidateEnabledSample(): void {
    this.enabledSampleRevision++;
  }

  needsEnabledSample(at = this.deps.now()): boolean {
    return this.enabledSample?.day !== Math.floor(at / DAY_MS) ||
      this.enabledSample.revision !== this.enabledSampleRevision;
  }

  /** Only the trusted foreground-input listener calls this. */
  observeForegroundInput(readEnabled: (current: () => boolean) => Promise<EnabledPluginUsageSample>): boolean {
    const admission = this.admit();
    if (admission === null) return false;
    const at = this.deps.now();
    if (!this.needsEnabledSample(at)) return true;
    const revision = this.enabledSampleRevision;
    const sample = { day: Math.floor(at / DAY_MS), revision };
    this.enabledSample = sample;
    const current = () => this.enabledSample === sample && this.enabledSampleRevision === revision && this.admit() === admission;
    void Promise.resolve().then(() => current() ? readEnabled(current) : undefined).then(result => {
      if (!result || !current()) return;
      for (const identity of result.identities) this.record(admission, identity, { kind: 'enabled' }, at);
      if (!result.complete && this.enabledSample === sample) this.enabledSample = undefined;
    }).catch(() => {
      if (this.enabledSample === sample) this.enabledSample = undefined;
    });
    return true;
  }

  add(admission: number, target: PluginUsageReportTarget, releaseId: string, at: number, fact: PluginUsageOperationFact): void {
    if (this.admit() !== admission || !isValidPluginResourceId(target.pluginId) || !releaseId || releaseId.length > 128) return;
    const day = utcDay(at);
    const expiresAt = Date.parse(day) + 2 * DAY_MS;
    if (expiresAt <= this.deps.now() || this.pending.size >= MAX_PENDING) return;

    let enabledKey: string | undefined;
    if (fact.kind === 'enabled') {
      this.loadDayMarks();
      enabledKey = createHash('sha256').update(JSON.stringify([
        day, this.scope, target.scope, target.organizationId, target.pluginId,
      ])).digest('hex');
      if (this.acknowledgedEnabled.has(enabledKey) || this.pendingEnabled.has(enabledKey)) return;
      this.pendingEnabled.add(enabledKey);
    }
    const event = { eventId: randomUUID(), pluginId: target.pluginId, releaseId, day, ...fact };
    this.pending.set(event.eventId, { event, target, expiresAt, enabledKey, attempted: false });
    this.schedule();
  }

  invalidate(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flight?.abort();
    this.pending.clear();
    this.pendingEnabled.clear();
    this.enabledSample = undefined;
    this.failures = 0;
    this.nextSendAt = 0;
  }

  private loadDayMarks(): void {
    const day = utcDay(this.deps.now());
    if (this.day === day) return;
    this.day = day;
    this.acknowledgedEnabled.clear();
    try {
      for (const key of this.deps.dayMarks?.read(day) ?? []) this.acknowledgedEnabled.add(key);
    } catch { /* A missing mark can only cause another server-deduplicated report. */ }
  }

  private expire(now: number): void {
    for (const row of this.pending.values()) {
      if (row.expiresAt <= now) this.drop(row.event.eventId);
    }
  }

  private drop(eventId: string): void {
    const key = this.pending.get(eventId)?.enabledKey;
    if (key) this.pendingEnabled.delete(key);
    this.pending.delete(eventId);
  }

  private schedule(): void {
    if (this.timer || this.flight || !this.pending.size) return;
    let expiresAt = Infinity;
    for (const row of this.pending.values()) expiresAt = Math.min(expiresAt, row.expiresAt);
    const delay = Math.min(this.nextSendAt - performance.now(), expiresAt - this.deps.now(), 2_147_483_647);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, Math.max(0, delay));
    this.timer.unref?.();
  }

  private async drain(): Promise<void> {
    const admission = this.admit();
    if (admission === null) return;
    this.expire(this.deps.now());
    if (performance.now() < this.nextSendAt) {
      this.schedule();
      return;
    }
    const first = this.pending.values().next().value;
    if (!first) return;
    const { target } = first;
    const controller = new AbortController();
    this.flight = controller;
    const guard = () => {
      if (this.admit() !== admission) throw new Error('Plugin usage reporting scope changed');
      controller.signal.throwIfAborted();
    };
    const rows: QueuedEvent[] = [];
    let bytes = ENVELOPE_BYTES;
    for (const row of this.pending.values()) {
      if (row.target.scope !== target.scope || row.target.organizationId !== target.organizationId ||
          row.attempted !== first.attempted) continue;
      bytes += Buffer.byteLength(JSON.stringify(row.event)) + (rows.length ? 1 : 0);
      if (rows.length === PLUGIN_USAGE_BATCH_MAX_ITEMS || bytes > PLUGIN_USAGE_BATCH_MAX_BYTES) break;
      rows.push(row);
    }
    let retry = false;
    let retryAt = 0;
    try {
      if (!first.attempted) {
        const supported = await this.deps.supports(target, controller.signal, guard);
        guard();
        if (!supported) {
          for (const { event } of rows) this.drop(event.eventId);
          return;
        }
      }
      // A capability probe can cross UTC expiration. Never ship expired facts.
      this.expire(this.deps.now());
      const live = rows.filter(row => this.pending.has(row.event.eventId));
      if (!live.length) return;
      for (const row of live) row.attempted = true;
      const ack = await this.deps.send(target, live.map(row => row.event), controller.signal, guard);
      guard();
      const keys: string[] = [];
      for (const eventId of [...ack.accepted, ...ack.duplicate]) {
        const row = this.pending.get(eventId);
        if (row?.enabledKey) this.loadDayMarks();
        if (row?.enabledKey && row.event.day === this.day && this.acknowledgedEnabled.size < MAX_PENDING) {
          this.acknowledgedEnabled.add(row.enabledKey);
          keys.push(row.enabledKey);
        }
        this.drop(eventId);
      }
      for (const { eventId } of ack.rejected) this.drop(eventId);
      if (keys.length && this.day) void this.deps.dayMarks?.remember(this.day, keys, guard).catch(() => {});
      retry = live.some(row => this.pending.has(row.event.eventId));
    } catch (error) {
      if (this.admit() !== admission) return;
      const { statusCode, retryAt: deadline } = (error ?? {}) as { statusCode?: number; retryAt?: number };
      if (statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 413) {
        for (const { event } of rows) this.drop(event.eventId);
      } else {
        retry = true;
        if (Number.isFinite(deadline)) retryAt = deadline!;
      }
    } finally {
      this.flight = undefined;
      if (this.admit() === admission) {
        this.failures = retry ? Math.min(this.failures + 1, 5) : 0;
        const delay = retry ? Math.min(30_000 * 2 ** this.failures, MAX_BACKOFF_MS) : 1000;
        this.nextSendAt = performance.now() + Math.max(delay, retryAt - Date.now());
      }
      this.schedule();
    }
  }
}
