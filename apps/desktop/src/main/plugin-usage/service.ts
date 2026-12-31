import { readUsageHistory, readUsageHistorySummary } from './historyReadCore.js';
import { randomUUID } from 'node:crypto';
import type { PluginCallKind, PluginCallPurpose, PluginUsageSource } from '@cindy/plugin-protocol';
import type { DbClient } from '../localDb/client/DbClient.js';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import type {
  PluginUsageHandle,
  PluginUsageIdentity,
  PluginUsageOutcome,
  PluginUsageSummary,
  PluginUsageTransaction,
  PluginUsageEntryKind,
} from '../../shared/pluginUsage.js';
import { PluginUsageBuckets } from './buckets.js';
import type { PluginUsageReporting } from './reportingCore.js';
import { receiptTime } from './sendScheduler.js';
import { PluginRosterRanking, rosterUsageCutoff, ROSTER_USAGE_SQL, type RosterUsageRow } from './rosterRankingCore.js';

const MAX_AWAITING_OUTCOMES = 4096;

interface PendingOutcome {
  subjectId: string;
  report(failed?: 0 | 1): void;
}

export interface PluginUsageServiceDeps {
  client: DbClient;
  isCurrent(): boolean;
  deviceName: string;
  now?: () => number;
  reporting?: PluginUsageReporting;
  warn(): void;
}

export class PluginUsageService {
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private readonly handles = new Map<string, PluginUsageHandle>();
  private readonly paused = new Set<string>();
  private readonly pendingClears = new Map<string | null, number>();
  private readonly now: () => number;
  private readonly reporter?: PluginUsageBuckets;
  private readonly awaitingOutcomes = new Map<string, PendingOutcome>();
  private rosterRanking?: PluginRosterRanking;
  private lastReportingAdmission: number | null = null;

  constructor(private readonly deps: PluginUsageServiceDeps) {
    this.now = deps.now ?? Date.now;
    if (deps.reporting) {
      const reporting = deps.reporting;
      const scope = () => !this.stopped && deps.isCurrent() ? reporting.scope() : null;
      this.reporter = new PluginUsageBuckets({
        scope,
        scheduler: reporting.scheduler,
        fixedBucketWindow: reporting.fixedBucketWindow,
        sendBatch: reporting.sendBatch,
        resolveEncoding: reporting.resolveEncoding,
        send: reporting.send,
      });
    }
  }

  private assertCurrent(): void {
    if (!this.deps.isCurrent()) throw new Error('[HOST_NOT_READY] Plugin usage owner changed');
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('[HOST_NOT_READY] Plugin usage closed'));
    const result = this.tail.then(async () => {
      this.assertCurrent();
      const value = await fn();
      this.assertCurrent();
      return value;
    });
    this.tail = result.catch(() => this.deps.warn());
    return result;
  }

  initializeRosterRanking(): void {
    setImmediate(() => {
      void this.enqueue(async () => {
        const now = this.now();
        const cutoff = rosterUsageCutoff(now);
        const rows = await runAsBackgroundDbRpc(() =>
          this.deps.client.query<RosterUsageRow>(ROSTER_USAGE_SQL, [cutoff, cutoff]));
        this.assertCurrent();
        if (!this.stopped) this.rosterRanking = new PluginRosterRanking(rows, now);
      }).catch(() => undefined);
    });
  }

  readRosterRanking(now: number) {
    if (!this.stopped && this.deps.isCurrent()) return this.rosterRanking?.read(now);
  }

  private tx(body: PluginUsageTransaction, check?: () => void) {
    const preSend = () => {
      this.assertCurrent();
      check?.();
    };
    preSend();
    return this.deps.client.tx('pluginUsage.execute', body, undefined, preSend);
  }

  private async bindNow(identity: PluginUsageIdentity, previousRevision?: string, check?: () => void): Promise<void> {
    const handle = await this.tx({
      action: 'bind',
      identity,
      previousRevision,
      newId: randomUUID(),
      now: this.now(),
    }, check);
    this.assertCurrent();
    check?.();
    if (handle) this.handles.set(identity.ghostId, handle);
  }

  bind(identity: PluginUsageIdentity, previousRevision?: string, check?: () => void): Promise<void> {
    return this.enqueue(() => this.bindNow(identity, previousRevision, check));
  }

  ensure(identity: PluginUsageIdentity, check?: () => void): Promise<PluginUsageHandle | null> {
    if (this.stopped || !this.deps.isCurrent() || this.paused.has(identity.ghostId))
      return Promise.resolve(null);
    check?.();
    const existing = this.matchingHandle(identity);
    if (existing) return Promise.resolve(this.freeze(existing, identity));
    return this.enqueue(async () => {
      check?.();
      if (this.paused.has(identity.ghostId)) return null;
      if (!this.matchingHandle(identity)) await this.bindNow(identity, undefined, check);
      return this.matchingHandle(identity);
    }).then((handle) => {
      check?.();
      return handle && this.freeze(handle, identity);
    }).catch(() => null);
  }

  private matchingHandle(identity: PluginUsageIdentity): PluginUsageHandle | null {
    const handle = this.handles.get(identity.ghostId);
    return handle?.identity.revision === identity.revision && handle.identity.stableKey === identity.stableKey ? handle : null;
  }

  capture(identity: PluginUsageIdentity): PluginUsageHandle | null {
    if (this.stopped || !this.deps.isCurrent() || this.paused.has(identity.ghostId)) return null;
    const handle = this.handles.get(identity.ghostId);
    if (
      !handle ||
      handle.identity.revision !== identity.revision ||
      handle.identity.stableKey !== identity.stableKey
    ) {
      void this.bind(identity).catch(() => undefined);
      return null;
    }
    return this.freeze(handle, identity);
  }

  captureBound(ghostId: string, revision: string): PluginUsageHandle | null {
    if (this.stopped || !this.deps.isCurrent() || this.paused.has(ghostId)) return null;
    const handle = this.handles.get(ghostId);
    return handle?.identity.revision === revision ? this.freeze(handle, handle.identity) : null;
  }

  private freeze(handle: PluginUsageHandle, identity: PluginUsageIdentity): PluginUsageHandle {
    return { ...handle, identity: { ...identity }, reportTarget: null };
  }

  captureReporting(): number | null {
    const admission = this.reporter?.admit() ?? null;
    if (admission !== this.lastReportingAdmission) this.dropAwaitingOutcomes(null);
    this.lastReportingAdmission = admission;
    return admission;
  }

  invalidateReporting(): void {
    this.reporter?.invalidate();
    this.dropAwaitingOutcomes(null);
  }

  reportFunctionalCall(handle: PluginUsageHandle, admission: number | null, at: number, kind: PluginCallKind,
    source: PluginUsageSource, purpose: PluginCallPurpose = 'functional', callId?: string): void {
    if (admission === null || !this.reporter || this.pendingClears.has(null) || this.pendingClears.has(handle.subjectId)
        || admission !== this.captureReporting() || !handle.identity.releaseId) return;
    const current = this.captureBound(handle.identity.ghostId, handle.identity.revision);
    if (current?.subjectId !== handle.subjectId || current.historyGeneration !== handle.historyGeneration) return;
    const target = this.deps.reporting?.target(handle.identity);
    if (!target) return;
    const key = kind === 'tool' && callId && this.awaitingOutcomes.size < MAX_AWAITING_OUTCOMES
      ? this.outcomeKey(handle, callId) : undefined;
    const report = this.reporter.add(admission, handle.subjectId, target, handle.identity.releaseId, at, kind, source,
      undefined, key === undefined ? undefined : () => { this.awaitingOutcomes.delete(key); },
      purpose, kind === 'interaction' ? undefined : 'market');
    if (key !== undefined && report) this.awaitingOutcomes.set(key, { subjectId: handle.subjectId, report });
  }

  accept(
    handle: PluginUsageHandle,
    callId: string,
    toolName: string,
    sessionId: string | null,
    occurredAt: number,
    entryKind: PluginUsageEntryKind = 'tool',
    admission = this.captureReporting(),
    source: PluginUsageSource = 'unspecified',
    observeOutcome = false,
    check?: () => void,
    purpose: PluginCallPurpose = 'functional',
  ): void {
    const target = admission === null ? null : this.deps.reporting?.target(handle.identity);
    const time = target ? receiptTime(occurredAt, this.now()) : undefined;
    void this.enqueue(async () => {
      check?.();
      const refreshed = await this.tx({
        action: 'accept',
        handle: {
          ...handle,
          reportTarget: null,
        },
        callId,
        toolName,
        sessionId,
        occurredAt,
        entryKind,
      }, check);
      this.assertCurrent();
      check?.();
      if (refreshed?.recorded && entryKind === 'tool')
        this.rosterRanking?.accept(handle.identity.ghostId, handle.subjectId, occurredAt, this.now());
      if (
        refreshed?.recorded && target && handle.identity.releaseId && this.reporter &&
        !this.pendingClears.has(null) && !this.pendingClears.has(handle.subjectId) && admission === this.captureReporting()
      ) {
        const key = observeOutcome && (entryKind === 'tool' || entryKind === 'execution') &&
          this.awaitingOutcomes.size < MAX_AWAITING_OUTCOMES ? this.outcomeKey(handle, callId) : undefined;
        const report = this.reporter.add(admission, handle.subjectId, target, handle.identity.releaseId, occurredAt,
          entryKind, source, undefined, key === undefined ? undefined : () => { this.awaitingOutcomes.delete(key); },
          purpose, entryKind === 'control-point' ? 'legacy' : undefined, time);
        if (key !== undefined && report) this.awaitingOutcomes.set(key, { subjectId: handle.subjectId, report });
      }
      const current = this.handles.get(handle.identity.ghostId);
      if (
        refreshed &&
        current?.subjectId === handle.subjectId &&
        current.identity.revision === handle.identity.revision
      )
        this.handles.set(handle.identity.ghostId, refreshed);
    }).catch(() => undefined);
  }

  reportAccepted(
    subjectId: string,
    identity: PluginUsageIdentity,
    occurredAt: number,
    entryKind: PluginUsageEntryKind,
    source: PluginUsageSource = 'unspecified',
  ): void {
    const admission = this.captureReporting();
    const target = admission === null ? null : this.deps.reporting?.target(identity);
    if (target && identity.releaseId && this.reporter && !this.pendingClears.has(null) && !this.pendingClears.has(subjectId))
      this.reporter.add(admission, subjectId, target, identity.releaseId, occurredAt, entryKind, source,
        undefined, undefined, 'functional', entryKind === 'control-point' ? 'legacy' : undefined);
  }

  settle(handle: PluginUsageHandle, callId: string, outcome: PluginUsageOutcome, marketOnly = false): void {
    if (marketOnly) return this.completeOutcome(handle, callId, outcome);
    void this.enqueue(async () => {
      await this.tx({ action: 'settle', handle, callId, outcome });
      this.completeOutcome(handle, callId, outcome);
    }).catch(() => undefined);
  }

  private outcomeKey(handle: PluginUsageHandle, callId: string): string {
    return JSON.stringify([handle.subjectId, handle.historyGeneration, callId]);
  }

  private completeOutcome(handle: PluginUsageHandle, callId: string, outcome: PluginUsageOutcome): void {
    const key = this.outcomeKey(handle, callId);
    const pending = this.awaitingOutcomes.get(key);
    if (!pending) return;
    this.awaitingOutcomes.delete(key);
    pending.report(outcome === 'succeeded' ? 0 : outcome === 'failed' || outcome === 'timed-out' ? 1 : undefined);
  }

  private dropAwaitingOutcomes(subjectId: string | null): void {
    for (const [key, pending] of this.awaitingOutcomes) {
      if (subjectId !== null && pending.subjectId !== subjectId) continue;
      this.awaitingOutcomes.delete(key);
    }
  }

  async detach(ghostId: string): Promise<void> {
    this.handles.delete(ghostId);
    await this.enqueue(async () => {
      await this.tx({ action: 'detach', ghostId });
    });
  }

  async clear(subjectId: string | null): Promise<void> {
    this.pendingClears.set(subjectId, (this.pendingClears.get(subjectId) ?? 0) + 1);
    this.dropAwaitingOutcomes(subjectId);
    if (subjectId === null) this.reporter?.invalidate();
    else this.reporter?.clearSubject(subjectId);
    const affected = [...this.handles.values()].filter(
      (h) => subjectId === null || h.subjectId === subjectId,
    );
    for (const h of affected) this.paused.add(h.identity.ghostId);
    try {
      await this.enqueue(async () => {
        await this.tx({ action: 'clear', subjectId, now: this.now() });
        this.assertCurrent();
        this.rosterRanking?.clear(subjectId);
        for (const h of affected) {
          this.assertCurrent();
          const row = await this.deps.client.queryOne<{ generation: number }>(
            'SELECT history_generation AS generation FROM plugin_usage_subjects WHERE id=?',
            [h.subjectId],
          );
          this.assertCurrent();
          const current = this.handles.get(h.identity.ghostId);
          if (
            row &&
            current?.subjectId === h.subjectId &&
            current.identity.revision === h.identity.revision
          )
            this.handles.set(h.identity.ghostId, { ...current, historyGeneration: row.generation });
        }
      });
    } finally {
      const remaining = this.pendingClears.get(subjectId)! - 1;
      if (remaining === 0) this.pendingClears.delete(subjectId);
      else this.pendingClears.set(subjectId, remaining);
      for (const h of affected) this.paused.delete(h.identity.ghostId);
    }
  }

  async summary(subjectId: string): Promise<PluginUsageSummary | null> {
    await this.tail;
    this.assertCurrent();
    const summary = await runAsBackgroundDbRpc(() =>
      readUsageHistorySummary(this.deps.client, subjectId, this.deps.deviceName, this.now()));
    this.assertCurrent();
    return summary;
  }

  async history() {
    await this.tail;
    this.assertCurrent();
    const rows = await runAsBackgroundDbRpc(() => readUsageHistory(this.deps.client));
    this.assertCurrent();
    return rows;
  }

  async close(budgetMs = 2_000, quitting = false): Promise<void> {
    if (!quitting) this.reporter?.stop();
    this.rosterRanking = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        quitting ? this.tail.then(() => this.reporter?.flushOnExit()) : this.tail,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.deps.warn();
            resolve();
          }, budgetMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.stopped = true;
      this.reporter?.stop();
      this.dropAwaitingOutcomes(null);
    }
    this.handles.clear();
  }
}
