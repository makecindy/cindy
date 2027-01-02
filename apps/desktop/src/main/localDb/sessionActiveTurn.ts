import type { AgentEvent } from '@cindy/maker-core';
import { sessionErrorAttentionCutoffMs } from '@cindy/maker-shared/session-activity';
import { parseTurnInboxPolicy, type TurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';

import { drizzleForWrite } from './client/drizzleProxy.js';
import type { DbClient } from './client/DbClient.js';
import { getCurrentDbClientSnapshot, getDbClient, onCurrentDbClientInstalled } from './client/current';
import { listCindyMakePendingFailureSessionIds } from './cindyMakeAttention';
import { nonTerminalBoundaryMessage, sidebarErrorOccurredAfter, undismissedSidebarError } from './sessionTerminal.js';
import {
  getSessionInterruptionBootAt,
  setSessionInterruptionBootAtForTests,
} from './sessionInterruptionBoot';
import { botProfiles, botSessionLinks, messages, sessions } from './schema';
import { createLogger } from '../logger';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { boundedSummary } from '../maker-ipc/recoveryCoordinator.js';

const log = createLogger('session-active-turn');

let _quitFrozen = false;

export function freezeSessionActiveTurnMarkers(): void {
  _quitFrozen = true;
}

let _endedWriteSuppressions = 0;

export function beginSessionTurnEndedSuppression(): () => void {
  _endedWriteSuppressions += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _endedWriteSuppressions -= 1;
  };
}

export function isEndedWriteSuppressed(): boolean {
  return _quitFrozen || _endedWriteSuppressions > 0;
}

const turnTimingFields = {
  activeTurnStartedAt: sessions.activeTurnStartedAt,
  lastTurnEndedAt: sessions.lastTurnEndedAt,
  lastTurnInboxPolicy: sessions.lastTurnInboxPolicy,
};
type PersistedTurnTiming = {
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  lastTurnInboxPolicy?: TurnInboxPolicy | null;
};
type TurnPersistedPatch =
  | (PersistedTurnTiming & { lastTurnEndedAt: number })
  | { lastTurnInboxPolicy: TurnInboxPolicy | null; inboxHandledAt?: string };
type TurnEndedListener = (sessionId: string, patch: TurnPersistedPatch, context: unknown) => void;

let _onTurnEndedPersisted: TurnEndedListener | null = null;
let _captureTurnEndedPersistedContext: (() => unknown) | null = null;

export function setOnSessionTurnEndedPersisted(
  fn: TurnEndedListener | null,
  captureContext: (() => unknown) | null = null,
): void {
  _onTurnEndedPersisted = fn;
  _captureTurnEndedPersistedContext = fn ? captureContext : null;
}

function captureTurnEndedPersistedContext(): unknown {
  try {
    return _captureTurnEndedPersistedContext?.();
  } catch (err) {
    log.warn('capture turn-ended notify context failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

function notifyTurnEndedPersisted(sessionId: string, row: PersistedTurnTiming | undefined, context: unknown): void {
  if (!_onTurnEndedPersisted || row?.lastTurnEndedAt == null) return;
  try {
    _onTurnEndedPersisted(sessionId, {
      activeTurnStartedAt: row.activeTurnStartedAt,
      lastTurnEndedAt: row.lastTurnEndedAt,
      ...(row.lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy: parseTurnInboxPolicy(row.lastTurnInboxPolicy) } : {}),
    }, context);
  } catch (notifyErr) {
    log.warn('onTurnEndedPersisted notify failed', {
      sessionId,
      error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
    });
  }
}

const _writeChains = new Map<string, Promise<void>>();
interface NotificationTurn {
  startedAt: number;
  sequence: number;
  endedAt?: number;
}

interface SilentContinuationMarker {
  instanceId: string;
  generation: number;
  getOwnerDb(): DbClient | null;
  writtenDb: DbClient;
  startedAt: number;
  previousStartedAt: number | null;
  logicalStartedAt: number | null;
  logicalEndedAt: number | null;
  product: NotificationTurn | undefined;
  endedAt?: number;
  hideProjection?: boolean;
  locallySettled?: boolean;
  previous?: SilentContinuationMarker;
  stopRollbackRetry?: () => void;
}
const continuationMarkers = new Map<string, SilentContinuationMarker>();
type MarkerTerminal = Pick<AgentEvent, 'sessionInstanceId' | 'sessionTurnGeneration' | 'turnScope'>;

function retireContinuationMarker(sessionId: string): void {
  continuationMarkers.get(sessionId)?.stopRollbackRetry?.();
  continuationMarkers.delete(sessionId);
}

const _notificationTurns = new Map<string, NotificationTurn>();
let _notificationTurnSequence = 0;
const _inProcessActiveTurns = new Map<string, { startedAt: number; sequence: number }>();

function clearInProcessActiveTurnIfEnded(sessionId: string, endedAt: number): void {
  const active = _inProcessActiveTurns.get(sessionId);
  if (active && endedAt >= active.startedAt) {
    _inProcessActiveTurns.delete(sessionId);
  }
}

export function getSessionNotificationTurnSignal(sessionId: string) {
  const turn = _notificationTurns.get(sessionId);
  if (!turn) return undefined;
  const eventId = `turn:${turn.startedAt}:${turn.endedAt ?? turn.startedAt}`;
  return {
    id: `signal:${turn.sequence}`,
    ended: turn.endedAt !== undefined,
    ...(turn.endedAt !== undefined ? { persistedEventId: eventId } : {}),
    fallbackEventId: `${eventId}:signal-${turn.sequence}`,
  };
}

function captureSessionTurnEnd(sessionId: string, endedAt: number): number {
  const turn = _notificationTurns.get(sessionId);
  if (!turn || endedAt < turn.startedAt) return endedAt;
  turn.endedAt ??= endedAt;
  return turn.endedAt;
}

export function drainSessionActiveTurnWrites(sessionId: string): Promise<void> {
  return _writeChains.get(sessionId) ?? Promise.resolve();
}

function chainWrite(sessionId: string, op: () => Promise<void>, propagateFailure = false): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  const prev = _writeChains.get(sessionId) ?? Promise.resolve();
  const pending = prev.then(async () => {
    invalidateSessionGetFlight(sessionId);
    try {
      await op();
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  });
  const next = pending.catch(() => undefined);
  _writeChains.set(sessionId, next);
  return propagateFailure ? pending : next;
}

function captureMarkerDb() {
  try { return getDbClient().drizzle; }
  catch { return null; }
}

export function markSessionTurnStarted(sessionId: string): void {
  void queueSessionTurnStarted(sessionId, false);
}

export function markSessionTurnStartedDurable(sessionId: string, assertAdmission?: () => void, markerWritten?: (startedAt: number) => void, deferUntilDispatch = false, failOnWriterLock = false): Promise<void> {
  return queueSessionTurnStarted(sessionId, true, assertAdmission, markerWritten, deferUntilDispatch, failOnWriterLock);
}

function queueSessionTurnStarted(sessionId: string, durable: boolean, assertAdmission?: () => void, markerWritten?: (startedAt: number) => void, deferUntilDispatch = false, failOnWriterLock = false): Promise<void> {
  if (_quitFrozen) return durable ? Promise.reject(new Error('Turn markers are frozen')) : Promise.resolve();
  const startedAt = Date.now();
  const db = captureMarkerDb();
  retireContinuationMarker(sessionId);
  const sequence = ++_notificationTurnSequence;
  const previousInProcess = _inProcessActiveTurns.get(sessionId);
  _notificationTurns.set(sessionId, { startedAt, sequence });
  if (!deferUntilDispatch) {
    _inProcessActiveTurns.set(sessionId, { startedAt, sequence });
  } else {
    _inProcessActiveTurns.delete(sessionId);
  }
  const rollbackInProcessTurn = () => {
    if (deferUntilDispatch) return;
    if (_inProcessActiveTurns.get(sessionId)?.sequence !== sequence) return;
    if (previousInProcess) {
      _inProcessActiveTurns.set(sessionId, previousInProcess);
    } else {
      _inProcessActiveTurns.delete(sessionId);
    }
  };
  return chainWrite(sessionId, async () => {
    try {
      if (!db) {
        rollbackInProcessTurn();
        if (durable) throw new Error('DbClient not ready');
        return;
      }
      const update = db.update(sessions)
        .set({ activeTurnStartedAt: deferUntilDispatch ? null : startedAt })
        .where(eq(sessions.id, sessionId));
      if (assertAdmission) {
        assertAdmission();
        if (failOnWriterLock) {
          const previous = db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`).timeout;
          try {
            db.run(sql`PRAGMA busy_timeout = 0`);
            update.run();
          } finally {
            db.run(sql.raw('PRAGMA busy_timeout = ' + previous));
          }
        } else update.run();
        markerWritten?.(startedAt);
      } else {
        await update;
      }
    } catch (err) {
      rollbackInProcessTurn();
      log.warn('markSessionTurnStarted failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (durable) throw err;
    }
  }, durable);
}

export interface DeliveredElsewhereTurnExpectation {
  clientIds?: readonly string[];
  resultMessageClientId?: string | null;
  settledAt?: number;
}

export function recordSessionTurnInboxPolicy(sessionId: string, policy: TurnInboxPolicy | null): Promise<void> {
  return queueTurnInboxPolicy(sessionId, policy).then(() => undefined);
}

export function recordSessionTurnDeliveredElsewhere(
  sessionId: string,
  handledAt = Date.now(),
  expectedTurn?: DeliveredElsewhereTurnExpectation,
): Promise<boolean> {
  return queueTurnInboxPolicy(sessionId, 'silent', handledAt, expectedTurn);
}

function queueTurnInboxPolicy(
  sessionId: string,
  policy: TurnInboxPolicy | null,
  handledAt?: number,
  expectedTurn?: DeliveredElsewhereTurnExpectation,
): Promise<boolean> {
  if (_quitFrozen) return Promise.resolve(false);
  const db = captureMarkerDb();
  const notifyContext = captureTurnEndedPersistedContext();
  let recorded = false;
  return chainWrite(sessionId, async () => {
    recorded = await writeTurnInboxPolicy(sessionId, policy, db, notifyContext, handledAt, expectedTurn);
  }).then(() => recorded);
}

async function writeTurnInboxPolicy(
  sessionId: string, policy: TurnInboxPolicy | null, db: ReturnType<typeof captureMarkerDb>, notifyContext: unknown,
  handledAt?: number,
  expectedTurn?: DeliveredElsewhereTurnExpectation,
): Promise<boolean> {
  if (!db) return false;
  try {
    if (expectedTurn) {
      if (_inProcessActiveTurns.has(sessionId)) return false;
      const liveContinuation = continuationMarkers.get(sessionId);
      if (liveContinuation && liveContinuation.endedAt === undefined && !liveContinuation.hideProjection) {
        return false;
      }
      const [latestUser] = await db
        .select({
          clientId: messages.clientId,
          createdAt: messages.createdAt,
          rowid: sql<number>`"messages"."rowid"`,
        })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt)))
        .orderBy(desc(messages.createdAt), desc(sql.raw('"messages"."rowid"')))
        .limit(1);
      const hasExpectedClientIds = Boolean(expectedTurn.clientIds && expectedTurn.clientIds.length > 0);
      if (hasExpectedClientIds) {
        if (latestUser && !expectedTurn.clientIds!.includes(latestUser.clientId)) return false;
      }
      if (expectedTurn.resultMessageClientId) {
        const [resultMsg] = await db
          .select({
            createdAt: messages.createdAt,
            rowid: sql<number>`"messages"."rowid"`,
          })
          .from(messages)
          .where(and(
            eq(messages.sessionId, sessionId),
            eq(messages.role, 'assistant'),
            eq(messages.clientId, expectedTurn.resultMessageClientId),
            isNull(messages.rewindAt),
          ))
          .limit(1);
        if (!resultMsg) return false;
        if (!hasExpectedClientIds && latestUser && (
          latestUser.createdAt > resultMsg.createdAt ||
          (latestUser.createdAt === resultMsg.createdAt && latestUser.rowid > resultMsg.rowid)
        )) {
          return false;
        }
      } else if (expectedTurn.settledAt !== undefined) {
        const [latestAssistant] = await db
          .select({ createdAt: messages.createdAt })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
          .orderBy(desc(messages.createdAt), desc(sql.raw('"messages"."rowid"')))
          .limit(1);
        if (latestAssistant && latestAssistant.createdAt > expectedTurn.settledAt) {
          return false;
        }
      }
    }
    const result = await db.update(sessions)
      .set({ lastTurnInboxPolicy: policy, ...(handledAt === undefined ? {} : { inboxHandledAt: handledAt }) })
      .where(and(
        eq(sessions.id, sessionId),
        expectedTurn
          ? and(
              or(
                isNull(sessions.activeTurnStartedAt),
                and(isNotNull(sessions.lastTurnEndedAt), sql`${sessions.lastTurnEndedAt} >= ${sessions.activeTurnStartedAt}`),
              ),
              expectedTurn.settledAt !== undefined
                ? or(
                    isNull(sessions.activeTurnStartedAt),
                    sql`${sessions.activeTurnStartedAt} <= ${expectedTurn.settledAt}`,
                  )
                : undefined,
            )
          : undefined,
        handledAt === undefined ? sql`${sessions.lastTurnInboxPolicy} IS NOT ${policy}` : undefined,
      ))
      .run();
    if (result.changes === 0) return false;
    if (_onTurnEndedPersisted) {
      _onTurnEndedPersisted(sessionId, {
        lastTurnInboxPolicy: policy,
        ...(handledAt === undefined ? {} : { inboxHandledAt: new Date(handledAt).toISOString() }),
      }, notifyContext);
    }
    return true;
  } catch (err) {
    log.warn('record turn inbox policy failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function markSessionSilentContinuationStarted(
  sessionId: string,
  instanceId: string,
  generation: number,
  getOwnerDb: () => DbClient | null,
  isCurrent: () => boolean,
  warn: (error: unknown) => void,
): Promise<(() => void) | undefined> {
  if (isEndedWriteSuppressed()) return;
  const startedAt = Date.now();
  const product = _notificationTurns.get(sessionId);
  let marker: SilentContinuationMarker | undefined;
  await chainWrite(sessionId, async () => {
    try {
      const db = getOwnerDb();
      if (!db || !isCurrent() || _notificationTurns.get(sessionId) !== product) return;
      const [prior] = await db.drizzle.select({
        start: sessions.activeTurnStartedAt, end: sessions.lastTurnEndedAt,
      }).from(sessions).where(eq(sessions.id, sessionId));
      const current = getOwnerDb();
      if (!current || !isCurrent() || _notificationTurns.get(sessionId) !== product) return;
      if (!prior) {
        warn('marker row not available');
        return;
      }
      const result = await current.drizzle.update(sessions)
        .set({ activeTurnStartedAt: startedAt })
        .where(and(
          eq(sessions.id, sessionId),
          sql`${sessions.activeTurnStartedAt} IS ${prior.start}`,
          sql`${sessions.lastTurnEndedAt} IS ${prior.end}`,
          lt(sql`COALESCE(${sessions.activeTurnStartedAt}, 0)`, startedAt),
          lt(sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`, startedAt),
        )).run();
      if (result.changes !== 1) {
        warn('marker row did not advance');
        return;
      }
      const activeDb = getOwnerDb();
      if (!activeDb || _notificationTurns.get(sessionId) !== product) return;
      const previous = continuationMarkers.get(sessionId);
      const sameProduct = previous?.instanceId === instanceId && previous.product === product
        && previous.startedAt === prior.start && previous.getOwnerDb() === activeDb;
      const logicalEndedAt = (prior.end ?? 0) >= (prior.start ?? 0) ? prior.end : product?.endedAt ?? prior.end;
      marker = {
        instanceId, generation, getOwnerDb, writtenDb: current, startedAt, previousStartedAt: prior.start, product,
        logicalStartedAt: sameProduct ? previous.logicalStartedAt : prior.start,
        logicalEndedAt: sameProduct ? previous.logicalEndedAt : logicalEndedAt,
        hideProjection: !isCurrent(),
        previous: sameProduct && previous.endedAt !== undefined && !previous.hideProjection ? previous : undefined,
      };
      retireContinuationMarker(sessionId);
      continuationMarkers.set(sessionId, marker);
    } catch (error) {
      warn(error);
    }
  });

  const written = marker;
  if (!written) return;
  const restore = () => {
    void chainWrite(sessionId, async () => {
      if (continuationMarkers.get(sessionId) !== written || written.endedAt !== undefined) return;
      const db = written.getOwnerDb();
      if (!db) return;
      try {
        const result = await db.drizzle.update(sessions)
          .set({ activeTurnStartedAt: written.previousStartedAt })
          .where(and(eq(sessions.id, sessionId), eq(sessions.activeTurnStartedAt, written.startedAt))).run();
        if (continuationMarkers.get(sessionId) !== written) return;
        retireContinuationMarker(sessionId);
        if (result.changes === 1 && written.previous) {
          written.previous.locallySettled = true;
          continuationMarkers.set(sessionId, written.previous);
        }
      } catch (error) {
        log.warn('silent continuation marker restore failed', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };
  return () => {
    if (continuationMarkers.get(sessionId) !== written || written.endedAt !== undefined) return;
    written.stopRollbackRetry ??= onCurrentDbClientInstalled(restore);
    restore();
  };
}

export function noteSilentContinuationSettled(sessionId: string, instanceId: string, generation: number): void {
  const marker = continuationMarkers.get(sessionId);
  if (marker?.instanceId === instanceId && marker.generation === generation) marker.locallySettled = true;
}

export function forgetSilentContinuationProjection(sessionId: string, instanceId: string): void {
  const marker = continuationMarkers.get(sessionId);
  if (marker?.instanceId !== instanceId) return;
  if (marker.endedAt !== undefined) {
    retireContinuationMarker(sessionId);
  } else {
    marker.hideProjection = true;
    marker.previous = undefined;
  }
}

export function clearSilentContinuationMarkers(): void {
  for (const marker of continuationMarkers.values()) marker.stopRollbackRetry?.();
  continuationMarkers.clear();
}

export function getSilentContinuationTiming(
  sessionId: string, persistedStart: number | null, client: DbClient,
): { startedAt: number | null; endedAt: number | null; settledEndAt?: number | null } | undefined {
  const marker = continuationMarkers.get(sessionId);
  if (marker && !marker.hideProjection && marker.startedAt === persistedStart &&
    marker.getOwnerDb() === client && _notificationTurns.get(sessionId) === marker.product) {
    const endedAt = marker.logicalEndedAt ?? marker.product?.endedAt ?? null;
    return { startedAt: marker.logicalStartedAt, endedAt, ...(marker.locallySettled && { settledEndAt: endedAt }) };
  }
}

function endSilentContinuation(
  sessionId: string, event: MarkerTerminal | undefined, observedAt: number,
  barrier: Promise<unknown>, notifyContext: unknown,
): boolean {
  const marker = continuationMarkers.get(sessionId);
  if (!marker || !event || event.turnScope === 'background' || marker.instanceId !== event.sessionInstanceId ||
    marker.generation !== event.sessionTurnGeneration) return false;
  const admittedDb = marker.getOwnerDb() ?? marker.writtenDb;
  if (marker.endedAt !== undefined) return true;
  const endedAt = Math.max(observedAt, marker.startedAt);
  marker.endedAt = endedAt;
  marker.previous = undefined;
  marker.stopRollbackRetry?.();
  void chainWrite(sessionId, async () => {
    await barrier.catch(() => undefined);
    const db = marker.getOwnerDb() ?? admittedDb;
    if (_notificationTurns.get(sessionId) !== marker.product) return;
    try {
      const [row] = await db.drizzle.update(sessions)
        .set({ lastTurnEndedAt: sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(and(
          eq(sessions.id, sessionId),
          eq(sessions.activeTurnStartedAt, marker.startedAt),
          lt(sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`, marker.startedAt),
        )).returning(turnTimingFields);
      if (marker.getOwnerDb()) notifyTurnEndedPersisted(sessionId, row, notifyContext);
    } catch (error) {
      log.warn('silent continuation marker end failed', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return true;
}

export function markSessionTurnEnded(sessionId: string, endedAtOverride?: number, event?: MarkerTerminal): void {
  if (isEndedWriteSuppressed()) return;
  const notifyContext = captureTurnEndedPersistedContext();
  const observedAt = Math.min(endedAtOverride ?? Date.now(), Date.now());
  const endedAt = captureSessionTurnEnd(sessionId, observedAt);
  clearInProcessActiveTurnIfEnded(sessionId, endedAt);
  if (event && endSilentContinuation(sessionId, event, observedAt, Promise.resolve(), notifyContext)) return;
  enqueueEndedWrite(
    sessionId,
    endedAt,
    notifyContext,
    undefined,
    true,
  );
}

export function markSessionTurnEndedIfStarted(sessionId: string, event?: MarkerTerminal): void {
  if (isEndedWriteSuppressed()) return;
  const notifyContext = captureTurnEndedPersistedContext();
  const observedAt = Date.now();
  const endedAt = captureSessionTurnEnd(sessionId, observedAt);
  clearInProcessActiveTurnIfEnded(sessionId, endedAt);
  if (event && endSilentContinuation(sessionId, event, observedAt, Promise.resolve(), notifyContext)) return;
  enqueueEndedWrite(
    sessionId,
    endedAt,
    notifyContext,
    undefined,
    true,
    undefined,
    true,
  );
}

export async function markSessionTurnEndedDurable(sessionId: string, endedAt: number, assertUndispatchedCurrent?: () => void): Promise<boolean> {
  const suppressed = () => _quitFrozen || (!assertUndispatchedCurrent && _endedWriteSuppressions > 0);
  if (suppressed()) return false;
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('DbClient not ready');
  const assertCurrent = () => {
    if (getCurrentDbClientSnapshot() !== owner) throw new Error('Turn marker owner changed');
    if (suppressed()) throw new Error('Turn markers are frozen');
    assertUndispatchedCurrent?.();
  };
  assertCurrent();
  const observedAt = captureSessionTurnEnd(sessionId, Math.min(endedAt, Date.now()));
  clearInProcessActiveTurnIfEnded(sessionId, observedAt);
  await enqueueEndedWrite(sessionId, observedAt, captureTurnEndedPersistedContext(), owner.client.drizzle, true, assertCurrent);
  return true;
}

export function markGoalTurnEndedDurable(
  sessionId: string, endedAt: number, assertAdmission: () => void,
): Promise<void> {
  assertAdmission();
  if (isEndedWriteSuppressed()) throw new Error('Turn markers are frozen');
  const captured = captureSessionTurnEnd(sessionId, endedAt);
  clearInProcessActiveTurnIfEnded(sessionId, captured);
  return enqueueEndedWrite(
    sessionId, captured, captureTurnEndedPersistedContext(),
    captureMarkerDb(), true, assertAdmission,
  );
}

export function markSessionTurnEndedAfterBarrier(
  sessionId: string, barrier: Promise<unknown>, event?: MarkerTerminal,
): void {
  if (isEndedWriteSuppressed()) return;
  const observedAt = Date.now();
  const endedAt = captureSessionTurnEnd(sessionId, observedAt);
  clearInProcessActiveTurnIfEnded(sessionId, endedAt);
  const turn = _notificationTurns.get(sessionId);
  const notifyContext = captureTurnEndedPersistedContext();
  if (endSilentContinuation(sessionId, event, observedAt, barrier, notifyContext)) return;
  const db = captureMarkerDb();
  const enqueue = () => {
    if (_notificationTurns.get(sessionId) !== turn) return;
    void enqueueEndedWrite(sessionId, endedAt, notifyContext, db, true);
  };
  void barrier.then(enqueue, enqueue);
}

export async function ackSessionTurnEndedDurable(
  sessionId: string,
  endedAtOverride?: number,
): Promise<number> {
  const endedAt = Math.min(endedAtOverride ?? Date.now(), Date.now());
  const notifyContext = captureTurnEndedPersistedContext();
  clearInProcessActiveTurnIfEnded(sessionId, endedAt);
  if (!_quitFrozen) await enqueueEndedWrite(sessionId, endedAt, notifyContext);
  return endedAt;
}

export async function ackSessionTurnEndedIfUnchanged(
  sessionId: string,
  expectedStartedAt: number,
  scope?: { client: DbClient; assertCommit(): void; publish(sessionId: string, patch: PersistedTurnTiming): void },
): Promise<boolean> {
  if (_quitFrozen) return false;
  const endedAt = Date.now();
  const capturedInProcess = _inProcessActiveTurns.get(sessionId);
  const expectedSequence =
    capturedInProcess && capturedInProcess.startedAt === expectedStartedAt
      ? capturedInProcess.sequence
      : undefined;
  const notifyContext = captureTurnEndedPersistedContext();
  const db = scope ? drizzleForWrite(scope.client, scope.assertCommit) : captureMarkerDb();
  let landed = false;
  await chainWrite(sessionId, async () => {
    try {
      if (!db || (scope && _quitFrozen)) return;
      const update = db.update(sessions)
        .set({ lastTurnEndedAt: sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(and(eq(sessions.id, sessionId), eq(sessions.activeTurnStartedAt, expectedStartedAt),
          scope ? sql`COALESCE(${sessions.lastTurnEndedAt}, 0) < ${expectedStartedAt}` : undefined))
        .returning(turnTimingFields);
      scope?.assertCommit();
      const [row] = await update.all();
      landed =
        row?.activeTurnStartedAt === expectedStartedAt &&
        row.lastTurnEndedAt != null &&
        row.lastTurnEndedAt >= expectedStartedAt;
      if (
        landed &&
        row?.lastTurnEndedAt != null &&
        expectedSequence !== undefined &&
        _inProcessActiveTurns.get(sessionId)?.sequence === expectedSequence
      ) {
        clearInProcessActiveTurnIfEnded(sessionId, row.lastTurnEndedAt);
      }
      if (landed && scope) scope.publish(sessionId, row);
      else if (landed) notifyTurnEndedPersisted(sessionId, row, notifyContext);
    } catch (err) {
      if (scope) throw err;
      log.warn('ackSessionTurnEndedIfUnchanged failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, !!scope);
  return landed;
}

function enqueueEndedWrite(
  sessionId: string, endedAt: number, notifyContext: unknown, db = captureMarkerDb(),
  preserveCompleted = false, assertAdmission?: () => void, onlyIfStarted = false,
): Promise<void> {
  return chainWrite(sessionId, async () => {
    try {
      if (!db) {
        if (assertAdmission) throw new Error('DbClient not ready');
        return;
      }
      const update = db
        .update(sessions)
        .set({ lastTurnEndedAt: preserveCompleted
          ? sql`CASE WHEN ${sessions.activeTurnStartedAt} IS NOT NULL
              AND ${sessions.lastTurnEndedAt} >= ${sessions.activeTurnStartedAt}
            THEN ${sessions.lastTurnEndedAt}
            ELSE MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt}) END`
          : sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(onlyIfStarted
          ? and(eq(sessions.id, sessionId), isNotNull(sessions.activeTurnStartedAt))
          : eq(sessions.id, sessionId));
      if (assertAdmission) {
        assertAdmission();
        if ((await update.run()).changes !== 1) throw new Error('Turn marker is missing');
      } else if (onlyIfStarted) {
        if ((await update.run()).changes === 0) return;
      } else {
        await update;
      }
      if (_onTurnEndedPersisted) {
        const [row] = await db
          .select(turnTimingFields)
          .from(sessions)
          .where(eq(sessions.id, sessionId));
        notifyTurnEndedPersisted(sessionId, row, notifyContext);
      }
    } catch (err) {
      log.warn('markSessionTurnEnded failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (assertAdmission) throw err;
    }
  }, Boolean(assertAdmission));
}

export function _setBootAtMsForTests(ms: number): void {
  setSessionInterruptionBootAtForTests(ms);
}

export interface InterruptedBotTaskLink {
  botId: string;
  role: string;
  profileStatus: string;
}

export async function listInterruptedPendingRows(
  options: { includeBotTasks?: boolean; sessionId?: string; ids?: string[]; client?: DbClient } = {},
): Promise<{ sessionId: string; startedAt: number; botTask?: InterruptedBotTaskLink }[]> {
  const db = (options.client ?? getDbClient()).drizzle;
  const listedSource = inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES);
  const visibleBotRole = inArray(botSessionLinks.role, [
    'canonical',
    'delegation',
    'routine',
    'channel',
  ]);
  const rows = await db
    .select({
      id: sessions.id,
      source: sessions.source,
      startedAt: sessions.activeTurnStartedAt,
      botId: botSessionLinks.botId,
      botRole: botSessionLinks.role,
      botStatus: botProfiles.status,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(
      and(
        options.sessionId === undefined ? undefined : eq(sessions.id, options.sessionId),
        options.ids ? inArray(sessions.id, options.ids) : undefined,
        eq(sessions.status, 'active'),
        isNull(sessions.hiddenAt),
        options.includeBotTasks
          ? or(listedSource, and(eq(sessions.source, 'bot'), visibleBotRole))
          : listedSource,
        gt(sessions.activeTurnStartedAt, sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`),
        gt(sessions.activeTurnStartedAt, sql`COALESCE(${sessions.clearedAt}, 0)`),
        lt(sessions.activeTurnStartedAt, getSessionInterruptionBootAt()),
      ),
    );
  return rows.flatMap((r) =>
    r.startedAt == null
      ? []
      : [
          {
            sessionId: r.id,
            startedAt: r.startedAt,
            ...(r.source === 'bot' && r.botId && r.botRole && r.botStatus
              ? { botTask: { botId: r.botId, role: r.botRole, profileStatus: r.botStatus } }
              : {}),
          },
        ],
  );
}

export async function listInterruptedPendingSessionIds(): Promise<string[]> {
  const rows = await listInterruptedPendingRows();
  return rows.map((r) => r.sessionId);
}

function pendingErrorTailIds(db: DbClient['drizzle'], ids?: string[], occurrenceCutoff?: number) {
  return db.select({ rowid: sql<number>`"messages".rowid`.as('rowid') })
    .from(sessions)
    .innerJoin(messages, sql`${sql.raw('"messages"."rowid"')} = (
      SELECT tail.rowid FROM messages tail
      WHERE tail.session_id = ${sessions.id}
        AND tail.rewind_at IS NULL
        AND tail.created_at > COALESCE(${sessions.clearedAt}, 0)
        AND ${nonTerminalBoundaryMessage('tail')}
      ORDER BY tail.created_at DESC, tail.rowid DESC
      LIMIT 1
    )`)
    .where(
      and(
        eq(sessions.status, 'active'),
        inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
        isNull(sessions.hiddenAt),
        ids ? inArray(sessions.id, ids) : undefined,
        eq(messages.role, 'error'),
        sql`CASE WHEN ${messages.role} = 'error' THEN (${undismissedSidebarError()})
          ${occurrenceCutoff === undefined ? sql.empty() : sql`AND (${sidebarErrorOccurredAfter(occurrenceCutoff)})`}
          ELSE 0 END`,
      ),
    );
}

export async function listErrorTailPendingRows(nowMs: number = Date.now()) {
  const db = getDbClient().drizzle;
  return db.select({ sessionId: messages.sessionId, clientId: messages.clientId }).from(messages)
    .where(inArray(sql<number>`"messages".rowid`, pendingErrorTailIds(db, undefined, sessionErrorAttentionCutoffMs(nowMs)))).all();
}

export async function scanPendingErrors(client: DbClient, ids: string[]) {
  const db = client.drizzle;
  return db.select({ sessionId: messages.sessionId, clientId: messages.clientId, id: messages.id,
    rowid: sql<number>`"messages".rowid`, createdAt: messages.createdAt }).from(messages)
    .where(inArray(sql<number>`"messages".rowid`, pendingErrorTailIds(db, ids))).all();
}

export async function dismissObservedError(client: DbClient, observed: Awaited<ReturnType<typeof scanPendingErrors>>[number],
  assertCommit: () => void) {
  const db = drizzleForWrite(client, assertCommit);
  const raw = messages.content;
  const legacy = sql`json_object('message', ${raw}, 'dismissed', json('true'))`;
  const update = db.update(messages).set({ content: sql`CASE WHEN json_valid(${raw}) THEN
    CASE WHEN json_type(${raw}) = 'object' THEN json_set(${raw}, '$.dismissed', json('true'))
    ELSE ${legacy} END ELSE ${legacy} END` })
    .where(and(eq(messages.id, observed.id), eq(messages.sessionId, observed.sessionId),
      eq(messages.clientId, observed.clientId), eq(messages.createdAt, observed.createdAt),
      sql`rowid = ${observed.rowid}`, inArray(sql<number>`rowid`, pendingErrorTailIds(db, [observed.sessionId])))).returning();
  assertCommit();
  const [row] = await update.all();
  return row;
}

export async function listErrorTailPendingSessionIds(nowMs: number = Date.now()): Promise<string[]> {
  const [rows, makeFailures] = await Promise.all([
    listErrorTailPendingRows(nowMs),
    listCindyMakePendingFailureSessionIds(nowMs),
  ]);
  return [...new Set([...rows.map((r) => r.sessionId), ...makeFailures])];
}

function notEmptyModelChangeMarker() {
  return sql`CASE
    WHEN ${messages.role} = 'assistant' AND ${messages.content} IN ('', '""')
      AND json_valid(${messages.agentMeta})
    THEN CASE WHEN json_type(${messages.agentMeta}, '$.modelChange') = 'object'
      AND json_type(${messages.agentMeta}, '$.modelChange.fromModel') = 'text'
      AND json_type(${messages.agentMeta}, '$.modelChange.toModel') = 'text'
      AND json_type(${messages.agentMeta}, '$.modelChange.modelOnly') = 'true'
    THEN 0 ELSE 1 END
    ELSE 1 END`;
}

export async function hasAssistantProgressAfterMessage(
  sessionId: string,
  userClientId: string,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ found: sql<number>`1` })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        inArray(messages.role, ['assistant', 'tool_use', 'thinking', 'ask_user', 'plan_review']),
        notEmptyModelChangeMarker(),
        isNull(messages.rewindAt),
        sql`EXISTS (
          SELECT 1 FROM messages u
          WHERE u.session_id = ${sessionId}
            AND u.client_id = ${userClientId}
            AND u.rewind_at IS NULL
            AND (${messages.createdAt} > u.created_at
              OR (${messages.createdAt} = u.created_at AND ${sql.raw('"messages"."rowid"')} > u.rowid))
        )`,
      ),
    )
    .limit(1);
  return Boolean(row?.found);
}

export async function getRecoveryContextSnapshot(
  sessionId: string,
  userClientId: string,
): Promise<{
  contextTokens: number;
  contextWindow: number;
  progressCount: number;
  recentProgress: Array<{
    role: 'assistant' | 'tool_use' | 'thinking' | 'ask_user' | 'plan_review';
    summary: string;
  }>;
}> {
  const db = getDbClient().drizzle;
  const progressRoles = ['assistant', 'tool_use', 'thinking', 'ask_user', 'plan_review'] as const;
  const afterUser = sql`EXISTS (
    SELECT 1 FROM messages u
    WHERE u.session_id = ${sessionId}
      AND u.client_id = ${userClientId}
      AND u.rewind_at IS NULL
      AND (${messages.createdAt} > u.created_at
        OR (${messages.createdAt} = u.created_at AND ${sql.raw('"messages"."rowid"')} > u.rowid))
  )`;
  const visibleProgress = and(
    eq(messages.sessionId, sessionId),
    inArray(messages.role, progressRoles),
    notEmptyModelChangeMarker(),
    isNull(messages.rewindAt),
    afterUser,
  );
  const [session, countRow, recentRows] = await Promise.all([
    db
      .select({ contextTokens: sessions.contextTokens, contextWindow: sessions.contextWindow })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(messages)
      .where(visibleProgress),
    db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(visibleProgress)
      .orderBy(desc(messages.createdAt), desc(sql.raw('"messages"."rowid"')))
      .limit(6),
  ]);

  return {
    contextTokens: session[0]?.contextTokens ?? 0,
    contextWindow: session[0]?.contextWindow ?? 0,
    progressCount: Number(countRow[0]?.count ?? 0),
    recentProgress: recentRows.reverse().map((row) => ({
      role: normalizeRecoveryRole(row.role),
      summary: summarizeRecoveryContent(row.content),
    })),
  };
}

function normalizeRecoveryRole(
  role: string,
): 'assistant' | 'tool_use' | 'thinking' | 'ask_user' | 'plan_review' {
  if (
    role === 'tool_use' ||
    role === 'thinking' ||
    role === 'ask_user' ||
    role === 'plan_review'
  ) return role;
  return 'assistant';
}

function summarizeRecoveryContent(raw: string): string {
  let value: unknown = raw;
  try {
    value = JSON.parse(raw);
  } catch {
  }
  let summary = '';
  if (typeof value === 'string') {
    summary = value;
  } else if (Array.isArray(value)) {
    summary = value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const record = part as Record<string, unknown>;
        if (typeof record.text === 'string') return record.text;
        if (typeof record.toolName === 'string') return `tool ${record.toolName}`;
        if (typeof record.name === 'string') return `tool ${record.name}`;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  } else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.toolName === 'string') summary = `tool ${record.toolName}`;
    else if (typeof record.name === 'string') summary = `tool ${record.name}`;
    else if (typeof record.text === 'string') summary = record.text;
    else if (typeof record.summary === 'string') summary = record.summary;
    else if (typeof record.command === 'string') summary = `command ${record.command}`;
  }
  return boundedSummary(summary);
}

export function _resetSessionActiveTurnStateForTests(): void {
  _writeChains.clear();
  _notificationTurns.clear();
  _inProcessActiveTurns.clear();
  clearSilentContinuationMarkers();
  _notificationTurnSequence = 0;
  _quitFrozen = false;
  _endedWriteSuppressions = 0;
  _onTurnEndedPersisted = null;
  setSessionInterruptionBootAtForTests(Date.now());
}
