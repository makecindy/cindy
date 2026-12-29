import { createHash, randomUUID } from 'node:crypto';
import {
  isValidPluginResourceId,
  legacyPluginInstallSource,
  PLUGIN_USAGE_BATCH_FORMAT,
  type PluginUsageBatch,
  type PluginUsageBatchAck,
  type PluginUsageBatchOperation,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
  type PluginInstallSource,
  type PluginUsageOperationFact,
  type PluginUsageOperationInput,
  type PluginUsageOperationsAck,
} from '@cindy/plugin-protocol';
import type { PluginUsageIdentity, PluginUsageReportTarget } from '../../shared/pluginUsage.js';
import type { EnabledPluginUsageSample } from './identity.js';
import {
  FrozenUsagePacket, PluginUsageSendScheduler, receiptBackoff, receiptError, receiptGuard, receiptTime,
  remainingReceiptMs, takeReceiptBatch, type ReceiptRow, type ReceiptTime, type UsageGuard,
} from './sendScheduler.js';

const MAX_PENDING = 4096;
const DAY_MS = 86_400_000;


function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

interface QueuedEvent extends ReceiptRow<PluginUsageOperationInput> {
  enabledKey?: string;
  legacySource?: PluginInstallSource;
}

interface OperationGroup {
  target: PluginUsageReportTarget;
  install: boolean;
  open: Map<string, QueuedEvent>;
  probe?: AbortController;
  retryAt: number;
  failures: number;
  expiryJob: object;
}

type OperationEncoding = false | 'legacy' | 'attributed' | { batch: true; attribution: boolean };
type WireEvent = PluginUsageOperationInput | PluginUsageBatchOperation;

export type PluginInstallationPermission = 'legacy' | 'attributed';

export interface PluginEnabledDayMarks {
  read(day: string): readonly string[];
  remember(day: string, keys: readonly string[], guard: () => void): Promise<void>;
}

type RequestContext = [target: PluginUsageReportTarget, signal: AbortSignal, guard: UsageGuard];

export class PluginUsageOperations {
  private readonly groups = new Map<string, OperationGroup>();
  private readonly packets = new Set<FrozenUsagePacket<WireEvent>>();
  private readonly scheduler: PluginUsageSendScheduler;
  private readonly pendingEnabled = new Set<string>();
  private readonly acknowledgedEnabled = new Set<string>();
  private day: string | undefined;
  private scope: string | null = null;
  private organizationId: string | null = null;
  private generation = 0;
  private installationGeneration = 0;
  private enabledSampleRevision = 0;
  private enabledSample?: { day: number; revision: number };

  constructor(private readonly deps: {
    scope(): { key: string; organizationId: string | null } | null;
    allowed(): boolean;
    target(identity: PluginUsageIdentity): PluginUsageReportTarget | null;
    now(): number;
    scheduler?: PluginUsageSendScheduler;
    dayMarks?: PluginEnabledDayMarks;
    installationPermission(): PluginInstallationPermission | null;
    supports(...context: RequestContext): Promise<OperationEncoding>;
    send(target: PluginUsageReportTarget, events: PluginUsageOperationInput[], signal: AbortSignal, guard: UsageGuard): Promise<PluginUsageOperationsAck>;
    sendBatch?(target: PluginUsageReportTarget, batch: PluginUsageBatch, signal: AbortSignal, guard: UsageGuard): Promise<PluginUsageBatchAck>;
  }) { this.scheduler = deps.scheduler ?? new PluginUsageSendScheduler(); }

  private syncScope(): boolean {
    const scope = this.deps.scope();
    const key = scope?.key ?? null;
    const organizationId = scope?.organizationId ?? null;
    if (key !== this.scope || organizationId !== this.organizationId) {
      this.invalidate();
      this.scope = key;
      this.organizationId = organizationId;
    }
    return scope !== null;
  }

  admit(): number | null {
    return this.syncScope() && this.deps.allowed() ? this.generation : null;
  }

  admitInstallation(): number | null {
    return this.syncScope() ? this.installationGeneration : null;
  }

  record(admission: number, identity: PluginUsageIdentity, fact: PluginUsageOperationFact,
    at = this.deps.now(), legacySource?: QueuedEvent['legacySource']): void {
    if (!identity.releaseId) return;
    const target = this.deps.target(identity);
    if (target) this.add(admission, target, identity.releaseId, at, fact, legacySource);
  }

  invalidateEnabledSample(): void {
    this.enabledSampleRevision++;
  }

  needsEnabledSample(at = this.deps.now()): boolean {
    return this.enabledSample?.day !== Math.floor(at / DAY_MS) ||
      this.enabledSample.revision !== this.enabledSampleRevision;
  }

  observeForegroundInput(readEnabled: (current: () => boolean) => Promise<EnabledPluginUsageSample>): boolean {
    const admission = this.admit();
    if (admission === null) return false;
    const at = this.deps.now();
    const time = receiptTime(at, at);
    if (!this.needsEnabledSample(at)) return true;
    const revision = this.enabledSampleRevision;
    const sample = { day: Math.floor(at / DAY_MS), revision };
    this.enabledSample = sample;
    const current = () => this.enabledSample === sample && this.enabledSampleRevision === revision && this.admit() === admission;
    void Promise.resolve().then(() => current() ? readEnabled(current) : undefined).then(result => {
      if (!result || !current()) return;
      for (const identity of result.identities) {
        const target = identity.releaseId ? this.deps.target(identity) : null;
        if (target) this.add(admission, target, identity.releaseId!, at, { kind: 'enabled' }, undefined, time);
      }
      if (!result.complete && this.enabledSample === sample) this.enabledSample = undefined;
    }).catch(() => {
      if (this.enabledSample === sample) this.enabledSample = undefined;
    });
    return true;
  }

  add(admission: number, target: PluginUsageReportTarget, releaseId: string, at: number,
    fact: PluginUsageOperationFact, legacySource?: QueuedEvent['legacySource'], time = receiptTime(at, this.deps.now())): void {
    const install = fact.kind === 'install';
    if ((install ? this.admitInstallation() : this.admit()) !== admission || remainingReceiptMs(time, this.deps.now()) < 0 ||
        !isValidPluginResourceId(target.pluginId) || !releaseId || releaseId.length > 128) return;
    const day = utcDay(at);
    let enabledKey: string | undefined;
    if (fact.kind === 'enabled') {
      this.loadDayMarks();
      enabledKey = createHash('sha256').update(JSON.stringify([
        day, this.scope, target.scope, target.organizationId, target.pluginId,
      ])).digest('hex');
      if (this.acknowledgedEnabled.has(enabledKey) || this.pendingEnabled.has(enabledKey)) return;
    }
    const item = { eventId: randomUUID(), pluginId: target.pluginId, releaseId, day, ...fact };
    const release = this.scheduler.reserve(Buffer.byteLength(JSON.stringify(item)) + 32);
    if (!release) return;
    if (enabledKey) this.pendingEnabled.add(enabledKey);
    const key = JSON.stringify([target.ownerId, target.serverRoot, target.scope, target.organizationId, install]);
    let group = this.groups.get(key);
    if (!group) {
      group = { target, install, open: new Map(), retryAt: 0, failures: 0, expiryJob: {} };
      this.groups.set(key, group);
    }
    group.open.set(item.eventId, { item, time, enabledKey, legacySource, release: () => {
      if (enabledKey) this.pendingEnabled.delete(enabledKey);
      release();
    } });
    this.scheduleExpiry(group, time);
    this.schedule(group);
  }

  invalidate(): void {
    this.installationGeneration++;
    this.revokePermission();
  }

  revokePermission(): void {
    this.generation++;
    for (const group of this.groups.values()) {
      this.scheduler.cancel(group);
      this.scheduler.cancel(group.expiryJob);
      group.probe?.abort();
      for (const row of group.open.values()) row.release();
      group.open.clear();
    }
    this.groups.clear();
    for (const packet of this.packets) packet.clear(() => true);
    this.pendingEnabled.clear();
    this.enabledSample = undefined;
  }

  private loadDayMarks(): void {
    const day = utcDay(this.deps.now());
    if (this.day === day) return;
    this.day = day;
    this.acknowledgedEnabled.clear();
    try {
      for (const key of this.deps.dayMarks?.read(day) ?? []) this.acknowledgedEnabled.add(key);
    } catch { }
  }

  private expire(group: OperationGroup): void {
    for (const [id, row] of group.open) {
      if (remainingReceiptMs(row.time, this.deps.now()) < 0) {
        row.release();
        group.open.delete(id);
      }
    }
  }

  private scheduleExpiry(group: OperationGroup, time: ReceiptTime): void {
    this.scheduler.scheduleExpiry(group.expiryJob, time, () => {
      this.expire(group);
      for (const row of group.open.values()) this.scheduleExpiry(group, row.time);
    });
  }

  private schedule(group: OperationGroup): void {
    if (!group.open.size || group.probe) return;
    this.scheduler.schedule(group, { root: group.target.serverRoot, mode: group.install ? 'install' : 'operation',
      at: Math.max(group.retryAt, performance.now()), run: () => this.drain(group) });
  }

  private async drain(group: OperationGroup): Promise<void> {
    if (!this.syncScope()) return;
    const generation = this.generation;
    this.expire(group);
    const first = group.open.values().next().value;
    if (!first) return;
    const { target, install } = group;
    const controller = new AbortController();
    group.probe = controller;
    const permission = () => {
      if (!this.syncScope() || this.generation !== generation) throw new Error('Plugin usage reporting scope changed');
      const value = install ? this.deps.installationPermission() : this.deps.allowed() ? 'attributed' : null;
      if (!value) throw new Error('Plugin usage reporting permission unavailable');
      return value;
    };
    const discard = () => {
      for (const row of group.open.values()) row.release();
      group.open.clear();
      this.scheduler.cancel(group.expiryJob);
    };
    const guard = receiptGuard(() => { controller.signal.throwIfAborted(); permission(); },
      () => remainingReceiptMs(first.time, this.deps.now()));
    let supported: OperationEncoding;
    let currentPermission: PluginInstallationPermission;
    try { currentPermission = permission(); }
    catch { group.probe = undefined; discard(); return; }
    try {
      supported = await this.deps.supports(target, controller.signal, guard);
      if (controller.signal.aborted) return;
      try { currentPermission = permission(); }
      catch { discard(); return; }
      group.retryAt = 0;
      group.failures = 0;
    } catch (error) {
      if (controller.signal.aborted) return;
      try { permission(); } catch { discard(); return; }
      const { permanent, retryAt } = receiptError(error);
      if (permanent) discard();
      else {
        const delay = receiptBackoff(group.failures++);
        group.retryAt = performance.now() + delay;
        if (retryAt !== undefined || (error as { statusCode?: number } | null)?.statusCode === 429) {
          this.scheduler.pause(target.serverRoot, delay, retryAt);
        }
      }
      return;
    } finally {
      group.probe = undefined;
      if (group.retryAt) this.schedule(group);
    }
    if (!supported) { discard(); return; }
    this.expire(group);
    const batch = typeof supported === 'object' && currentPermission === 'attributed' && !!this.deps.sendBatch;
    const rich = currentPermission === 'attributed' &&
      (supported === 'attributed' || typeof supported === 'object' && supported.attribution);
    const project = ({ item, time, legacySource }: QueuedEvent): WireEvent => {
      let event = item;
      if (item.kind === 'install' && item.installAttribution && !rich) {
        const { installAttribution, ...rest } = item;
        event = { ...rest, installSource: legacySource ?? legacyPluginInstallSource(installAttribution) };
      }
      if (!batch) return event;
      const { day: _day, ...fact } = event;
      return { ...fact, occurredAt: new Date(time.wall).toISOString() };
    };
    const selected = takeReceiptBatch(group.open.values(), project, batch
      ? { format: PLUGIN_USAGE_BATCH_FORMAT, family: 'operation', items: [] }
      : { format: PLUGIN_USAGE_OPERATIONS_FORMAT, events: [] });
    const rows = selected.map(old => ({ ...old, item: project(old) }));
    const enabled = new Map(selected.map(row => [row.item.eventId, { key: row.enabledKey, day: row.item.day }]));
    for (const { item } of selected) group.open.delete(item.eventId);
    if (!group.open.size) this.scheduler.cancel(group.expiryJob);
    const requiresAttribution = batch || rows.some(row => row.item.kind === 'install' && row.item.installAttribution);
    if (rows.length) {
      const packet = new FrozenUsagePacket(rows, this.scheduler, target.serverRoot, install ? 'install' : 'operation',
        () => {
          if (permission() === 'legacy' && requiresAttribution) throw new Error('Plugin usage reporting permission changed');
        }, async (items, signal, check) => {
          const ack = batch
            ? await this.deps.sendBatch!(target, { format: PLUGIN_USAGE_BATCH_FORMAT, family: 'operation', items: items as PluginUsageBatchOperation[] }, signal, check)
            : await this.deps.send(target, items as PluginUsageOperationInput[], signal, check);
          check();
          this.loadDayMarks();
          const keys: string[] = [];
          for (const id of [...ack.accepted, ...ack.duplicate]) {
            const mark = enabled.get(id);
            if (mark?.key && mark.day === this.day && this.acknowledgedEnabled.size < MAX_PENDING) {
              this.acknowledgedEnabled.add(mark.key);
              keys.push(mark.key);
            }
          }
          if (keys.length && this.day) void this.deps.dayMarks?.remember(this.day, keys, check).catch(() => {});
          return new Set([...ack.accepted, ...ack.duplicate, ...ack.rejected.map(row => row.eventId)]);
        }, () => { this.packets.delete(packet); });
      this.packets.add(packet);
      packet.start();
    }
    this.schedule(group);
  }
}
