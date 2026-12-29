import '../../../desktop/src/main/maker-ipc/usageLimitAutoResume.ts';
import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { listInterruptedResumeCandidateRows } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.ts';
import { listInterruptedPendingRows } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { botSessionInputBlockReason, isShadowedCompanionSession } from '../../../desktop/src/main/maker-ipc/botSessionInputGuard.ts';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.ts';
import { consumeUpdateResume } from '../../../desktop/src/main/maker-host/startupInterruptedResume.ts';
import {
  STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS,
  StartupAutoContinuePending,
} from '../../../desktop/src/main/maker-ipc/startupAutoContinuePending.ts';
import {
  StartupInterruptedAutoResumeRunner,
  type StartupInterruptedAutoResumeSummary,
} from '../../../desktop/src/main/maker-ipc/startupInterruptedAutoResume.ts';

export type StartupResumeSummary = StartupInterruptedAutoResumeSummary;
export type StartupResumeOutcome = 'accepted' | 'rejected' | 'superseded';
export type StartupRestoredReleaseOutcome = 'released' | 'refused' | 'ineligible' | 'superseded';
export interface StartupResumeReceipt { kind: 'queued' | 'waiting'; id: string }
export interface StartupResumeCandidate { sessionId: string; interruptedAt: number; activity: string | null }

export interface StartupResumeDispatcher {
  bindSessionCancellation?(cancel: (sessionId: string) => void): void;
  receipt(sessionId: string): Promise<StartupResumeReceipt | null>;
  isEligible(sessionId: string): Promise<boolean>;
  isStopped(sessionId: string): Promise<boolean>;
  probeConnectivity(): Promise<boolean>;
  resume(
    sessionId: string, itemId: string, isCurrent: () => boolean, onAbandoned?: () => void,
  ): Promise<StartupResumeOutcome>;
  park(sessionId: string, itemId: string, isCurrent: () => boolean): Promise<StartupResumeOutcome>;
  releaseRestored(sessionId: string, isCurrent: () => boolean): Promise<StartupRestoredReleaseOutcome>;
}

export const STARTUP_RESUME_SUMMARY_WAIT_MS = 25_000;

export interface StartupResumeCorePorts {
  dispatcher: StartupResumeDispatcher | null;
  scope(): string;
  db(): unknown;
  isHeld(): boolean;
  holdGeneration(): number;
  isEnabled(): boolean;
  hasUpdateResume(): boolean;
  takeUpdateResume(): boolean;
  isDeclared(): boolean;
  canStart(): boolean;
  listCandidates(): Promise<StartupResumeCandidate[]>;
  listStartupCandidates(group: StartupResumeGroup, isCurrent: () => boolean): Promise<StartupResumeCandidate[]>;
  readInterruption(sessionId: string): Promise<number | null>;
  publishPatch(sessionId: string, patch: Record<string, unknown>): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface HostStartupResumeSources {
  dispatcher: StartupResumeDispatcher | null;
  profileDir: string;
  version: string;
  isHeld(): boolean;
  holdGeneration(): number;
  isDeclared(): boolean;
  isReady(): boolean;
  hasDeviceLink(): boolean;
  companionShadow(): ((botId: string) => boolean) | null;
  waitForCompanionShadow(): Promise<((botId: string) => boolean) | null>;
  publish(event: { type: 'session_changed'; sessionId: string; patch: Record<string, unknown> }): void;
  log: { info(message: string, fields?: Record<string, unknown>): void };
}

type Kind = 'online' | 'offline';
type StartupResumeGroup = 'ordinary' | 'companion';

interface Batch {
  readonly afterUpdate: boolean;
  readonly scope: string;
  readonly db: unknown;
  deciding: boolean;
  readonly runners: StartupInterruptedAutoResumeRunner[];
  readonly reconciled: Set<string>;
  readonly kinds: Map<string, Kind>;
  readonly covered: Map<string, string>;
  readonly unknown: Set<string>;
  readonly itemIds: Map<string, string>;
  readonly restored: Set<string>;
  readonly reconciledUnknown: Set<string>;
  readonly rechecks: Map<string, unknown>;
  readonly failures: Map<string, number>;
  readonly abandoned: Set<string>;
  readonly stopped: Set<string>;
  waiters: Array<() => void>;
  ordinarySummary: StartupResumeSummary;
  summary: Promise<StartupResumeSummary>;
}

const DISABLED: StartupResumeSummary = { mode: 'disabled', count: 0 };
const NONE: StartupResumeSummary = { mode: 'none', count: 0 };

export async function listHostInterruptedCandidates(
  isShadowed: ((botId: string) => boolean) | null,
  group: StartupResumeGroup | 'all' = 'all',
): Promise<StartupResumeCandidate[]> {
  const rows = await listInterruptedResumeCandidateRows(
    ({ botId, role, profileStatus }) => group !== 'ordinary'
      && botSessionInputBlockReason({ source: 'bot', role, profileStatus }) === null
      && !(isShadowed && isShadowedCompanionSession({ role, botId }, isShadowed)),
    group !== 'companion',
  );
  return rows.map(row => ({
    sessionId: row.sessionId,
    interruptedAt: row.interruptedAt,
    activity: row.lastToolUse?.toolName ?? null,
  }));
}

export function hostStartupResumePorts(sources: HostStartupResumeSources): StartupResumeCorePorts {
  const autoResumeEnabled = () => readInterruptedTurnAutoResumeSettingsFrom(sources.profileDir).enabled;
  let update: ReturnType<typeof consumeUpdateResume> | undefined;
  const hasUpdateResume = (): boolean => {
    if (update === undefined) {
      if (!sources.isDeclared() || sources.isHeld()) return false;
      update = consumeUpdateResume(sources.profileDir);
      if (update && update.version !== sources.version) {
        sources.log.info('update resume skipped: another version is running', { requested: update.version, running: sources.version });
        update = null;
      }
      if (autoResumeEnabled()) update = null;
    }
    const { dataOwnerId } = getActiveAppSession();
    if (!update?.isRecent() || (dataOwnerId !== null && dataOwnerId !== update.ownerId)) update = null;
    return update !== null && dataOwnerId !== null;
  };
  return {
    dispatcher: sources.dispatcher,
    scope: () => activeOwnerScopeKey(),
    db: () => getCurrentDbClientSnapshot()?.client ?? null,
    isHeld: () => sources.isHeld(),
    holdGeneration: () => sources.holdGeneration(),
    isEnabled: autoResumeEnabled,
    hasUpdateResume,
    takeUpdateResume() {
      const granted = hasUpdateResume();
      if (granted) update = null;
      return granted;
    },
    isDeclared: () => sources.isDeclared(),
    canStart: () => sources.isReady() && (sources.hasDeviceLink() || getActiveAppSession().mode === 'local'),
    listCandidates: () => listHostInterruptedCandidates(sources.companionShadow()),
    async listStartupCandidates(group, isCurrent) {
      if (group === 'ordinary') return listHostInterruptedCandidates(null, group);
      const pending = await listInterruptedPendingRows({ includeBotTasks: true });
      if (!isCurrent() || !pending.some(row => row.botTask)) return [];
      const shadow = await sources.waitForCompanionShadow();
      return isCurrent() && shadow ? listHostInterruptedCandidates(shadow, group) : [];
    },
    readInterruption: async sessionId => (await listInterruptedPendingRows({ sessionId }))[0]?.startedAt ?? null,
    publishPatch: (sessionId, patch) => sources.publish({ type: 'session_changed', sessionId, patch }),
    setTimer: (fn, delayMs) => {
      const timer = setTimeout(fn, delayMs);
      timer.unref?.();
      return timer;
    },
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: (message, fields) => sources.log.info(message, fields),
  };
}

export function createStartupResumeCore(ports: StartupResumeCorePorts) {
  const dispatcher = ports.dispatcher;
  let batch: Batch | null = null;
  const latched = new Set<string>();
  const starts = new Set<(b: Batch) => void>();
  const enabled = () => dispatcher !== null && (ports.hasUpdateResume() || ports.isEnabled());
  const enabledFor = (b: Batch | null) => b?.afterUpdate === true || enabled();
  const markers = new StartupAutoContinuePending({
    currentScope: () => ports.scope(),
    isEnabled: () => enabledFor(batch),
    readBootInterruption: sessionId => ports.readInterruption(sessionId),
    broadcastPatch: (sessionId, patch) => {
      try {
        ports.publishPatch(sessionId, patch);
      } catch (error) {
        ports.log('startup resume session patch failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      }
    },
    setTimer: (fn, delayMs) => ports.setTimer(fn, delayMs),
    clearTimer: handle => ports.clearTimer(handle),
    log: (message, fields) => ports.log(message, fields),
  });
  const isCurrent = (b: Batch) => batch === b && ports.scope() === b.scope && ports.db() === b.db;
  const current = () => (batch && isCurrent(batch) ? batch : null);
  const canResume = (b: Batch, id: string) => isCurrent(b) && !b.stopped.has(id);
  dispatcher?.bindSessionCancellation?.(id => {
    const b = current();
    if (!b || (!b.deciding && !b.reconciled.has(id))) return;
    b.stopped.add(id);
    for (const runner of b.runners) runner.cancelSession(id);
    if (b.rechecks.has(id)) ports.clearTimer(b.rechecks.get(id));
    b.rechecks.delete(id);
    b.unknown.delete(id);
    b.restored.delete(id);
    b.covered.delete(id);
    b.kinds.delete(id);
    markers.release(id);
  });
  const wake = (b: Batch) => {
    const waiters = b.waiters;
    b.waiters = [];
    for (const resolve of waiters) resolve();
  };
  const writable = async (b: Batch) => {
    while (isCurrent(b) && ports.isHeld()) await new Promise<void>(resolve => b.waiters.push(resolve));
    return isCurrent(b);
  };

  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

  const release = async (b: Batch, sessionId: string) => {
    try {
      while (await writable(b) && canResume(b, sessionId)) {
        const generation = ports.holdGeneration();
        const outcome = await dispatcher!.releaseRestored(sessionId, () => canResume(b, sessionId)
          && !ports.isHeld() && ports.holdGeneration() === generation);
        if (outcome === 'superseded' && ports.holdGeneration() !== generation) continue;
        if (canResume(b, sessionId) && (outcome === 'ineligible' || outcome === 'superseded')) {
          b.covered.delete(sessionId);
          b.kinds.delete(sessionId);
          b.restored.delete(sessionId);
          markers.release(sessionId);
        }
        return;
      }
    } catch (error) {
      ports.log('startup resume restored release failed', { sessionId, error: errorText(error) });
    }
  };

  const recheck = async (b: Batch, sessionId: string) => {
    b.rechecks.delete(sessionId);
    if (!canResume(b, sessionId) || !b.unknown.has(sessionId)) return;
    try {
      const receipt = await dispatcher!.receipt(sessionId);
      if (!canResume(b, sessionId)) return;
      b.unknown.delete(sessionId);
      if (!receipt) return;
      b.covered.set(sessionId, receipt.id);
      if (receipt.kind === 'queued' && b.reconciledUnknown.has(sessionId)) await release(b, sessionId);
    } catch (error) {
      const failures = (b.failures.get(sessionId) ?? 1) + 1;
      b.failures.set(sessionId, failures);
      ports.log('startup resume receipt still unknown', { sessionId, failures, error: errorText(error) });
    }
  };

  const markUnknown = (b: Batch, sessionId: string) => {
    if (!canResume(b, sessionId)) return;
    b.unknown.add(sessionId);
    if (b.rechecks.has(sessionId)) return;
    b.rechecks.set(sessionId, ports.setTimer(() => { void recheck(b, sessionId); }, STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS));
  };

  const attempt = async (b: Batch, sessionId: string, kind: Kind): Promise<boolean> => {
    let itemId = b.itemIds.get(sessionId);
    if (!itemId) b.itemIds.set(sessionId, itemId = randomUUID());
    while (await writable(b) && canResume(b, sessionId)) {
      if (kind === 'online') {
        const startedAt = await ports.readInterruption(sessionId);
        if (startedAt !== null && canResume(b, sessionId)) markers.noteDispatchStarting(sessionId, startedAt);
      }
      const generation = ports.holdGeneration();
      let outcome: StartupResumeOutcome;
      let abandoned = false;
      const abandon = () => {
        abandoned = true;
        if (!canResume(b, sessionId) || b.covered.get(sessionId) !== itemId) return;
        b.covered.delete(sessionId);
        b.abandoned.add(sessionId);
        markers.release(sessionId);
      };
      try {
        outcome = kind === 'online'
          ? await dispatcher!.resume(sessionId, itemId, () => canResume(b, sessionId) && !ports.isHeld(), abandon)
          : await dispatcher!.park(sessionId, itemId, () => canResume(b, sessionId) && !ports.isHeld());
      } catch (error) {
        markUnknown(b, sessionId);
        ports.log('startup resume receipt unknown', { sessionId, error: errorText(error) });
        return false;
      }
      if (!canResume(b, sessionId)) return false;
      if (outcome === 'accepted') {
        b.covered.set(sessionId, itemId);
        if (abandoned) {
          abandon();
          return false;
        }
        if (kind === 'offline') b.kinds.set(sessionId, 'offline');
        return true;
      }
      if (outcome === 'rejected' || ports.holdGeneration() === generation) return false;
    }
    return false;
  };

  const reconcile = async (b: Batch, group: StartupResumeGroup): Promise<StartupResumeCandidate[]> => {
    let candidates: StartupResumeCandidate[] = [];
    while (await writable(b)) {
      const generation = ports.holdGeneration();
      const canRead = () => isCurrent(b) && !ports.isHeld() && ports.holdGeneration() === generation;
      candidates = await ports.listStartupCandidates(group, canRead);
      if (canRead()) break;
    }
    const fresh: StartupResumeCandidate[] = [];
    for (const row of candidates) {
      if (!isCurrent(b)) break;
      if (b.stopped.has(row.sessionId) || b.reconciled.has(row.sessionId)) continue;
      b.reconciled.add(row.sessionId);
      try {
        const receipt = await dispatcher!.receipt(row.sessionId);
        if (!canResume(b, row.sessionId)) continue;
        if (!receipt) fresh.push(row);
        else {
          b.covered.set(row.sessionId, receipt.id);
          b.kinds.set(row.sessionId, receipt.kind === 'queued' ? 'online' : 'offline');
          if (receipt.kind === 'queued') {
            b.restored.add(row.sessionId);
            await release(b, row.sessionId);
          }
        }
      } catch (error) {
        if (!canResume(b, row.sessionId)) continue;
        b.kinds.set(row.sessionId, 'online');
        b.restored.add(row.sessionId);
        b.reconciledUnknown.add(row.sessionId);
        b.failures.set(row.sessionId, 1);
        markUnknown(b, row.sessionId);
        ports.log('startup resume receipt unknown', { sessionId: row.sessionId, error: errorText(error) });
      }
    }
    return fresh;
  };

  const restoreMarkers = async (b: Batch) => {
    const restored = [...b.restored];
    b.restored.clear();
    for (const sessionId of restored) {
      let startedAt: number | null = null;
      try {
        startedAt = await ports.readInterruption(sessionId);
      } catch (error) {
        ports.log('startup resume restored marker failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      }
      if (!isCurrent(b)) return;
      if (b.stopped.has(sessionId)) continue;
      if (startedAt === null) {
        markers.release(sessionId);
        continue;
      }
      markers.noteDispatchStarting(sessionId, startedAt);
      markers.noteDispatched(sessionId);
    }
  };

  const summarize = (b: Batch, ran: StartupResumeSummary): StartupResumeSummary => {
    if (ran.mode === 'disabled') return DISABLED;
    let online = 0;
    let offline = 0;
    for (const kind of b.kinds.values()) {
      if (kind === 'online') online += 1;
      else offline += 1;
    }
    if (online > 0) return { mode: 'resumed', count: online };
    return offline > 0 ? { mode: 'waiting-network', count: offline } : NONE;
  };

  const runGroup = async (b: Batch, group: StartupResumeGroup): Promise<StartupResumeSummary> => {
    let decided = false;
    const decide = (scheduled: readonly string[] = []) => {
      if (decided || (group === 'ordinary' && b.reconciled.size === 0)) return;
      decided = true;
      markers.decide(b.scope, [...b.restored, ...scheduled], group === 'companion');
    };
    const runner = new StartupInterruptedAutoResumeRunner({
      isAutoResumeEnabled: () => enabledFor(b),
      listCandidates: () => reconcile(b, group),
      isEligible: sessionId => dispatcher!.isEligible(sessionId),
      isAutoResumeStopped: sessionId => dispatcher!.isStopped(sessionId),
      probeConnectivity: () => dispatcher!.probeConnectivity(),
      isStillEligible: async sessionId => (await writable(b)) && dispatcher!.isEligible(sessionId),
      resumeSessionNow: sessionId => attempt(b, sessionId, 'online'),
      parkForNetworkRecovery: sessionId => attempt(b, sessionId, 'offline'),
      onBatchScheduled: sessionIds => {
        for (const sessionId of sessionIds) b.kinds.set(sessionId, 'online');
        decide(sessionIds);
      },
      onDispatchSettled: (sessionId, continued) => {
        if (continued || b.unknown.has(sessionId)) markers.noteDispatched(sessionId);
        else markers.release(sessionId);
      },
      now: () => Date.now(),
      setTimer: (fn, delayMs) => ports.setTimer(fn, delayMs),
      clearTimer: handle => ports.clearTimer(handle),
      log: (message, fields) => ports.log(message, fields),
    });
    b.runners.push(runner);
    try {
      return summarize(b, await runner.run());
    } catch (error) {
      ports.log('startup resume batch failed', { error: error instanceof Error ? error.message : String(error) });
      return NONE;
    } finally {
      try {
        if (isCurrent(b)) {
          decide();
          await restoreMarkers(b);
        }
      } catch (error) {
        ports.log('startup resume restored markers failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const run = async (b: Batch): Promise<StartupResumeSummary> => {
    try {
      const ordinary = await runGroup(b, 'ordinary');
      b.ordinarySummary = ordinary;
      if (!isCurrent(b) || ordinary.mode === 'disabled') return ordinary;
      const combined = await runGroup(b, 'companion');
      return combined.mode === 'disabled' || combined.mode === 'none' ? ordinary : combined;
    } finally {
      b.deciding = false;
    }
  };

  const cancel = () => {
    const b = batch;
    batch = null;
    if (!b) return;
    for (const runner of b.runners) runner.cancel();
    markers.cancel();
    for (const handle of b.rechecks.values()) ports.clearTimer(handle);
    b.rechecks.clear();
    wake(b);
  };

  const start = (): void => {
    if (!enabled() || !ports.isDeclared() || !ports.canStart() || latched.has(ports.scope()) || current()) return;
    cancel();
    const db = ports.db();
    if (db === null) return;
    const b: Batch = {
      afterUpdate: ports.takeUpdateResume(), scope: ports.scope(), db, deciding: true, runners: [], reconciled: new Set(),
      kinds: new Map(), covered: new Map(), unknown: new Set(), itemIds: new Map(), restored: new Set(),
      reconciledUnknown: new Set(), rechecks: new Map(), failures: new Map(), abandoned: new Set(), stopped: new Set(),
      waiters: [], ordinarySummary: NONE, summary: Promise.resolve(NONE),
    };
    batch = b;
    b.summary = run(b);
    for (const started of [...starts]) started(b);
  };

  const withinBudget = (pendingBatch: Batch | Promise<Batch>): Promise<StartupResumeSummary> => {
    let observed: Batch | undefined;
    const work = Promise.resolve(pendingBatch).then(b => {
      observed = b;
      return b.summary;
    });
    let handle: unknown;
    const timeout = new Promise<StartupResumeSummary>(resolve => {
      handle = ports.setTimer(() => resolve(observed && isCurrent(observed) ? observed.ordinarySummary : NONE), STARTUP_RESUME_SUMMARY_WAIT_MS);
    });
    return Promise.race([work, timeout]).finally(() => ports.clearTimer(handle));
  };

  const nextBatch = (scope: string): { batch: Promise<Batch>; stop(): void } => {
    let started!: (b: Batch) => void;
    const ready = new Promise<Batch>(resolve => {
      started = b => {
        if (b.scope !== scope) return;
        starts.delete(started);
        resolve(b);
      };
    });
    starts.add(started);
    return { batch: ready, stop: () => { starts.delete(started); } };
  };

  return {
    start,
    resumeAfterHold(): void {
      const b = current();
      if (b) wake(b);
      else start();
    },
    cancel,
    async summary(): Promise<StartupResumeSummary> {
      const scope = ports.scope();
      const b = current();
      if (b) {
        const reply = await withinBudget(b);
        if (reply.mode === 'disabled') latched.add(scope);
        return b.stopped.size && isCurrent(b) ? summarize(b, reply) : reply;
      }
      if (!enabled() || !ports.isDeclared() || latched.has(scope)) {
        latched.add(scope);
        return DISABLED;
      }
      const waiting = nextBatch(scope);
      try {
        const reply = await withinBudget(waiting.batch);
        if (reply.mode === 'disabled') latched.add(scope);
        return reply;
      } finally {
        waiting.stop();
      }
    },
    async settled(): Promise<void> {
      const b = current();
      if (!b) return;
      await b.summary;
      await Promise.all(b.runners.map(runner => runner.whenDispatchesSettled()));
    },
    async candidates(): Promise<StartupResumeCandidate[]> {
      const rows = await ports.listCandidates();
      const b = current();
      if (!b) return rows;
      return rows.filter(({ sessionId }) => !(b.deciding || (!b.abandoned.has(sessionId) && (b.runners.some(runner => runner.isCovering(sessionId))
        || b.covered.has(sessionId) || b.unknown.has(sessionId)))));
    },
    isAutoContinuePending(sessionId: string, startedAt: number): boolean {
      const b = current();
      return b !== null && !b.stopped.has(sessionId) && markers.isPending(sessionId, startedAt);
    },
    receiptId(sessionId: string): string | null {
      return current()?.covered.get(sessionId) ?? null;
    },
  };
}

export type HostStartupResume = ReturnType<typeof createStartupResumeCore>;
