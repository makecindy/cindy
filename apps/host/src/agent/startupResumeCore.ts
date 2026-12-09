import '../../../desktop/src/main/maker-ipc/usageLimitAutoResume.ts';
import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { listInterruptedResumeCandidateRows } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.ts';
import { listInterruptedPendingRows } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.ts';
import { StartupAutoContinuePending } from '../../../desktop/src/main/maker-ipc/startupAutoContinuePending.ts';
import {
  StartupInterruptedAutoResumeRunner,
  type StartupInterruptedAutoResumeSummary,
} from '../../../desktop/src/main/maker-ipc/startupInterruptedAutoResume.ts';

export type StartupResumeSummary = StartupInterruptedAutoResumeSummary;
export type StartupResumeOutcome = 'accepted' | 'rejected' | 'superseded';
export interface StartupResumeReceipt { kind: 'queued' | 'waiting'; id: string }
export interface StartupResumeCandidate { sessionId: string; interruptedAt: number; activity: string | null }

export interface StartupResumeDispatcher {
  receipt(sessionId: string): Promise<StartupResumeReceipt | null>;
  isEligible(sessionId: string): Promise<boolean>;
  isStopped(sessionId: string): Promise<boolean>;
  probeConnectivity(): Promise<boolean>;
  resume(sessionId: string, itemId: string, isCurrent: () => boolean): Promise<StartupResumeOutcome>;
  park(sessionId: string, itemId: string, isCurrent: () => boolean): Promise<StartupResumeOutcome>;
}

export interface StartupResumeCorePorts {
  dispatcher: StartupResumeDispatcher | null;
  scope(): string;
  db(): unknown;
  isHeld(): boolean;
  holdGeneration(): number;
  isEnabled(): boolean;
  listCandidates(): Promise<StartupResumeCandidate[]>;
  readInterruption(sessionId: string): Promise<number | null>;
  publishPatch(sessionId: string, patch: Record<string, unknown>): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface HostStartupResumeSources {
  dispatcher: StartupResumeDispatcher | null;
  profileDir: string;
  isHeld(): boolean;
  holdGeneration(): number;
  publish(event: { type: 'session_changed'; sessionId: string; patch: Record<string, unknown> }): void;
  log: { info(message: string, fields?: Record<string, unknown>): void };
}

type Kind = 'online' | 'offline';

interface Batch {
  readonly scope: string;
  readonly db: unknown;
  deciding: boolean;
  runner: StartupInterruptedAutoResumeRunner | null;
  readonly kinds: Map<string, Kind>;
  readonly covered: Map<string, string>;
  readonly unknown: Set<string>;
  readonly itemIds: Map<string, string>;
  readonly restored: string[];
  waiters: Array<() => void>;
  summary: Promise<StartupResumeSummary>;
}

const DISABLED: StartupResumeSummary = { mode: 'disabled', count: 0 };
const NONE: StartupResumeSummary = { mode: 'none', count: 0 };

export async function listHostInterruptedCandidates(): Promise<StartupResumeCandidate[]> {
  const rows = await listInterruptedResumeCandidateRows(() => false);
  return rows.map(row => ({
    sessionId: row.sessionId,
    interruptedAt: row.interruptedAt,
    activity: row.lastToolUse?.toolName ?? null,
  }));
}

export function hostStartupResumePorts(sources: HostStartupResumeSources): StartupResumeCorePorts {
  return {
    dispatcher: sources.dispatcher,
    scope: () => activeOwnerScopeKey(),
    db: () => getCurrentDbClientSnapshot()?.client ?? null,
    isHeld: () => sources.isHeld(),
    holdGeneration: () => sources.holdGeneration(),
    isEnabled: () => readInterruptedTurnAutoResumeSettingsFrom(sources.profileDir).enabled,
    listCandidates: () => listHostInterruptedCandidates(),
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
  const enabled = () => dispatcher !== null && ports.isEnabled();
  const markers = new StartupAutoContinuePending({
    currentScope: () => ports.scope(),
    isEnabled: enabled,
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
  const wake = (b: Batch) => {
    const waiters = b.waiters;
    b.waiters = [];
    for (const resolve of waiters) resolve();
  };
  const writable = async (b: Batch) => {
    while (isCurrent(b) && ports.isHeld()) await new Promise<void>(resolve => b.waiters.push(resolve));
    return isCurrent(b);
  };

  const attempt = async (b: Batch, sessionId: string, kind: Kind): Promise<boolean> => {
    const act = kind === 'online' ? dispatcher!.resume : dispatcher!.park;
    let itemId = b.itemIds.get(sessionId);
    if (!itemId) b.itemIds.set(sessionId, itemId = randomUUID());
    while (await writable(b)) {
      if (kind === 'online') {
        const startedAt = await ports.readInterruption(sessionId);
        if (startedAt !== null && isCurrent(b)) markers.noteDispatchStarting(sessionId, startedAt);
      }
      const generation = ports.holdGeneration();
      let outcome: StartupResumeOutcome;
      try {
        outcome = await act.call(dispatcher, sessionId, itemId, () => isCurrent(b) && !ports.isHeld());
      } catch (error) {
        b.unknown.add(sessionId);
        ports.log('startup resume receipt unknown', { sessionId, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
      if (outcome === 'accepted') {
        b.covered.set(sessionId, itemId);
        if (kind === 'offline') b.kinds.set(sessionId, 'offline');
        return true;
      }
      if (outcome === 'rejected' || ports.holdGeneration() === generation) return false;
    }
    return false;
  };

  const reconcile = async (b: Batch): Promise<StartupResumeCandidate[]> => {
    const fresh: StartupResumeCandidate[] = [];
    for (const row of await ports.listCandidates()) {
      try {
        const receipt = await dispatcher!.receipt(row.sessionId);
        if (!receipt) fresh.push(row);
        else {
          b.covered.set(row.sessionId, receipt.id);
          b.kinds.set(row.sessionId, receipt.kind === 'queued' ? 'online' : 'offline');
          if (receipt.kind === 'queued') b.restored.push(row.sessionId);
        }
      } catch {
        b.unknown.add(row.sessionId);
      }
    }
    return fresh;
  };

  const restoreMarkers = async (b: Batch) => {
    markers.decide(b.scope, b.restored);
    for (const sessionId of b.restored) {
      let startedAt: number | null = null;
      try {
        startedAt = await ports.readInterruption(sessionId);
      } catch (error) {
        ports.log('startup resume restored marker failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      }
      if (!isCurrent(b)) return;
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

  const run = async (b: Batch): Promise<StartupResumeSummary> => {
    const runner = new StartupInterruptedAutoResumeRunner({
      isAutoResumeEnabled: enabled,
      listCandidates: () => reconcile(b),
      isEligible: sessionId => dispatcher!.isEligible(sessionId),
      isAutoResumeStopped: sessionId => dispatcher!.isStopped(sessionId),
      probeConnectivity: () => dispatcher!.probeConnectivity(),
      isStillEligible: async sessionId => (await writable(b)) && dispatcher!.isEligible(sessionId),
      resumeSessionNow: sessionId => attempt(b, sessionId, 'online'),
      parkForNetworkRecovery: sessionId => attempt(b, sessionId, 'offline'),
      onBatchScheduled: sessionIds => {
        for (const sessionId of sessionIds) b.kinds.set(sessionId, 'online');
        markers.decide(b.scope, [...b.restored, ...sessionIds]);
      },
      onDispatchSettled: (sessionId, continued) => {
        if (continued || b.unknown.has(sessionId)) markers.noteDispatched(sessionId);
        else markers.release(sessionId);
      },
      setTimer: (fn, delayMs) => ports.setTimer(fn, delayMs),
      clearTimer: handle => ports.clearTimer(handle),
      log: (message, fields) => ports.log(message, fields),
    });
    b.runner = runner;
    try {
      return summarize(b, await runner.run());
    } catch (error) {
      ports.log('startup resume batch failed', { error: error instanceof Error ? error.message : String(error) });
      return NONE;
    } finally {
      try {
        if (isCurrent(b)) await restoreMarkers(b);
      } catch (error) {
        ports.log('startup resume restored markers failed', { error: error instanceof Error ? error.message : String(error) });
      } finally {
        b.deciding = false;
      }
    }
  };

  const cancel = () => {
    const b = batch;
    batch = null;
    if (!b) return;
    b.runner?.cancel();
    markers.cancel();
    wake(b);
  };

  const start = (): void => {
    if (!enabled() || current()) return;
    cancel();
    const b: Batch = {
      scope: ports.scope(), db: ports.db(), deciding: true, runner: null,
      kinds: new Map(), covered: new Map(), unknown: new Set(), itemIds: new Map(), restored: [],
      waiters: [], summary: Promise.resolve(NONE),
    };
    if (b.db === null) return;
    batch = b;
    b.summary = run(b);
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
      if (!enabled()) return DISABLED;
      return current()?.summary ?? NONE;
    },
    async settled(): Promise<void> {
      const b = current();
      if (!b) return;
      await b.summary;
      await b.runner?.whenDispatchesSettled();
    },
    async candidates(): Promise<StartupResumeCandidate[]> {
      const rows = await ports.listCandidates();
      const b = current();
      if (!b || !enabled()) return rows;
      return rows.filter(({ sessionId }) => !(b.deciding || b.runner?.isCovering(sessionId)
        || b.covered.has(sessionId) || b.unknown.has(sessionId)));
    },
    isAutoContinuePending(sessionId: string, startedAt: number): boolean {
      return current() !== null && markers.isPending(sessionId, startedAt);
    },
    receiptId(sessionId: string): string | null {
      return current()?.covered.get(sessionId) ?? null;
    },
  };
}

export type HostStartupResume = ReturnType<typeof createStartupResumeCore>;
