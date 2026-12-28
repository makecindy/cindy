import type { Maker, Session } from '@cindy/maker-core';
import { remoteAgentBusyReason } from '../../shared/remoteAgentLimits.js';

export class BotCapabilityRefreshDeferredError extends Error {
  readonly code = 'PRECONDITION_FAILED';

  constructor() {
    super('[PRECONDITION_FAILED] 伙伴能力正在刷新，请稍后再发送');
  }
}

export class BotRuntimeBecameBusyError extends Error {
  constructor() {
    super('Bot runtime became busy before compact refresh');
  }
}

export interface BotCompactRuntimeSession {
  readonly id: string;
  readonly instanceId: string;
  isTurnRunning(): boolean;
  getTurnControlSnapshot(): { active: boolean };
  listBackgroundTasks(): ReadonlyArray<unknown>;
  countPendingWakeContinuations?(): number;
}

export function isBotRuntimeTurnActive(session: BotCompactRuntimeSession): boolean {
  return session.isTurnRunning() || session.getTurnControlSnapshot().active;
}

export interface BotCompactBoundary {
  readonly sessionId: string;
  readonly sessionInstanceId: string;
  readonly firstObservedAt: number;
  readonly lastObservedAt: number;
  readonly boundaryCount: number;
}

export type BotCompactRuntimeRefreshOutcome = 'refreshed' | 'not-bot' | 'deferred';

type BotRuntimeRefreshAttempt = BotCompactRuntimeRefreshOutcome | 'refresh-failed';
export type BotCapabilityEpochSendOutcome = BotRuntimeRefreshAttempt | 'kept-current-runtime';

export async function refreshBotRuntimeAfterModelSelection<T>(deps: {
  current(): T | undefined;
  select(): Promise<void>;
  refresh(session: T): Promise<BotCompactRuntimeRefreshOutcome>;
}): Promise<BotCompactRuntimeRefreshOutcome> {
  const before = deps.current();
  await deps.select();
  const after = deps.current();
  if (!after || after !== before) return 'not-bot';
  return deps.refresh(after);
}

export interface BotCompactRuntimeRefreshDeps {
  hasPendingInteraction(sessionId: string): boolean;
  refresh(
    session: BotCompactRuntimeSession,
    boundary: BotCompactBoundary,
  ): Promise<BotCompactRuntimeRefreshOutcome>;
  now?: () => number;
  onError?: (sessionId: string, error: unknown) => void;
  onReady?: (sessionId: string) => void;
}

export function botRuntimeRefreshNeedsReplacement(snapshot: {
  runtimeEpochChanged: boolean;
  runtimeEpochBaseline: boolean;
} | null | undefined): boolean {
  return !snapshot || !snapshot.runtimeEpochBaseline || snapshot.runtimeEpochChanged;
}

export function isFailedRuntimeRefresh(maker: Maker, session: Session): boolean {
  return session.hasStartedClosing() && session.getStatus() === 'error'
    && maker.getSessionCloseReason(session) === 'runtime-refresh';
}

export async function closeBotRuntimeIfIdle(maker: Maker, session: Session): Promise<boolean> {
  const retryFailedRefresh = isFailedRuntimeRefresh(maker, session);
  const result = await maker.closeSessionIfCurrent(
    session, 'runtime-refresh', retryFailedRefresh ? undefined : { onlyIfIdle: true },
  );
  return result === 'closed';
}

export async function replaceBotRuntimeAfterPreflight<T>(deps: {
  preflight(): Promise<boolean>;
  isCurrentOwner(): boolean;
  isIdle?(): boolean;
  closeIfIdle(): Promise<boolean>;
  bootstrap(): Promise<T>;
}): Promise<T | null> {
  if (!await deps.preflight()) return null;
  const assertCurrentOwner = () => {
    if (!deps.isCurrentOwner()) throw new Error('Bot runtime owner changed before compact refresh');
  };
  assertCurrentOwner();
  if (deps.isIdle && !deps.isIdle()) throw new BotRuntimeBecameBusyError();
  if (!await deps.closeIfIdle()) {
    assertCurrentOwner();
    throw new BotRuntimeBecameBusyError();
  }
  return deps.bootstrap();
}

export function createBotCompactRuntimeRefreshCoordinator(
  deps: BotCompactRuntimeRefreshDeps,
) {
  const now = deps.now ?? Date.now;
  const pending = new Map<
    string,
    { session: BotCompactRuntimeSession; boundary: BotCompactBoundary }
  >();
  const inFlight = new Map<string, {
    entry: { session: BotCompactRuntimeSession; boundary: BotCompactBoundary };
    operation: Promise<BotRuntimeRefreshAttempt | Error>;
  }>();

  function noteBoundary(session: BotCompactRuntimeSession): BotCompactBoundary {
    const at = now();
    const existing = pending.get(session.id);
    const sameInstance = existing?.session === session
      && existing.boundary.sessionInstanceId === session.instanceId;
    const boundary: BotCompactBoundary = {
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      firstObservedAt: sameInstance ? existing.boundary.firstObservedAt : at,
      lastObservedAt: at,
      boundaryCount: sameInstance ? existing.boundary.boundaryCount + 1 : 1,
    };
    pending.set(session.id, { session, boundary });
    return boundary;
  }

  async function attemptRefresh(
    session: BotCompactRuntimeSession,
    retryDeferredBoundary = false,
  ): Promise<BotRuntimeRefreshAttempt | Error> {
    const entry = pending.get(session.id);
    if (!entry || entry.session !== session || entry.boundary.sessionInstanceId !== session.instanceId) {
      return 'not-bot';
    }
    const existing = inFlight.get(session.id);
    if (existing) {
      if (existing.entry === entry) {
        const outcome = await existing.operation;
        if (outcome !== 'deferred' || !retryDeferredBoundary || pending.get(session.id) !== entry) return outcome;
        return attemptRefresh(session);
      }
      await existing.operation;
      return attemptRefresh(session);
    }
    if (
      isBotRuntimeTurnActive(session)
      || session.listBackgroundTasks().length > 0
      || (session.countPendingWakeContinuations?.() ?? 0) > 0
      || deps.hasPendingInteraction(session.id)
    ) {
      return 'deferred';
    }

    const operation = (async () => deps.refresh(session, entry.boundary))()
      .then((outcome) => {
        const current = pending.get(session.id);
        if (outcome !== 'deferred' && current === entry) {
          pending.delete(session.id);
        }
        if (outcome !== 'deferred' && (current === entry || (!current && outcome === 'refreshed'))) {
          deps.onReady?.(session.id);
        }
        return outcome;
      })
      .catch((error) => {
        if (error instanceof BotRuntimeBecameBusyError) return 'deferred' as const;
        deps.onError?.(session.id, error);
        const current = pending.get(session.id);
        if (current === entry || !current) deps.onReady?.(session.id);
        const limit = remoteAgentBusyReason(error);
        if (limit === 'DEVICE_LIMIT' || limit === 'TOTAL_LIMIT') return new Error(`[REMOTE_AGENT_BUSY] [${limit}]`);
        return 'refresh-failed' as const;
      })
      .finally(() => {
        if (inFlight.get(session.id)?.operation === operation) inFlight.delete(session.id);
      });
    inFlight.set(session.id, { entry, operation });
    return operation;
  }

  function isBlockedOnlyByBackgroundTasks(session: BotCompactRuntimeSession): boolean {
    return !isBotRuntimeTurnActive(session)
      && !deps.hasPendingInteraction(session.id)
      && !inFlight.has(session.id)
      && (session.listBackgroundTasks().length > 0
        || (session.countPendingWakeContinuations?.() ?? 0) > 0);
  }

  function clearForClosedSession(session: BotCompactRuntimeSession): void {
    if (pending.get(session.id)?.session === session) pending.delete(session.id);
  }

  function resetForTest(): void {
    pending.clear();
    inFlight.clear();
  }

  return {
    noteBoundary,
    async attempt(session: BotCompactRuntimeSession): Promise<BotCompactRuntimeRefreshOutcome> {
      const entry = pending.get(session.id);
      const outcome = await attemptRefresh(session, true);
      if (outcome === 'deferred' && entry?.session === session && pending.get(session.id) === entry
        && isBlockedOnlyByBackgroundTasks(session)) {
        deps.onReady?.(session.id);
      }
      return outcome instanceof Error || outcome === 'refresh-failed' ? 'deferred' : outcome;
    },
    async attemptForSend(session: BotCompactRuntimeSession): Promise<BotRuntimeRefreshAttempt> {
      const outcome = await attemptRefresh(session);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    clearForClosedSession,
    isBlockedOnlyByBackgroundTasks,
    hasPending: (sessionId: string, session?: BotCompactRuntimeSession) => {
      const entry = pending.get(sessionId);
      return !!entry && (!session || (entry.session === session
        && entry.boundary.sessionInstanceId === session.instanceId));
    },
    resetForTest,
  };
}

export type BotCompactRuntimeRefreshCoordinator = ReturnType<
  typeof createBotCompactRuntimeRefreshCoordinator
>;

export async function prepareBotCapabilityEpochBeforeSend<T extends {
  role: string;
  source: string;
  status: string;
  workingDir: string | null;
}>(session: BotCompactRuntimeSession, deps: {
  readSession(): Promise<T | null | undefined>;
  preflight(row: T & { workingDir: string }): Promise<boolean>;
  coordinator: BotCompactRuntimeRefreshCoordinator;
}): Promise<BotCapabilityEpochSendOutcome> {
  const row = await deps.readSession();
  if (!row || (row.role !== 'canonical' && row.role !== 'group' && row.role !== 'channel' && row.role !== 'thread' && row.role !== 'routine' && row.role !== 'collab')
    || (row.source !== 'bot' && row.role !== 'collab') || row.status !== 'active' || !row.workingDir) {
    return 'not-bot';
  }
  const { coordinator } = deps;
  if (!coordinator.hasPending(session.id, session)) {
    if (!await deps.preflight({ ...row, workingDir: row.workingDir })) return 'not-bot';
    coordinator.noteBoundary(session);
  }
  const outcome = await coordinator.attemptForSend(session);
  if (!coordinator.hasPending(session.id, session)) return outcome;
  if (coordinator.isBlockedOnlyByBackgroundTasks(session)) return 'kept-current-runtime';
  return outcome === 'refresh-failed' ? outcome : 'deferred';
}
