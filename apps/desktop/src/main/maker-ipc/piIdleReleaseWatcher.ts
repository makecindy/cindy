import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Maker, Session } from '@cindy/maker-core';
import { sessions } from '../localDb/schema.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { resolveAsyncQuestionIdleReleaseMinutes } from './claudeIdleReleaseWatcher.js';

export const piIdleReleaseIdleSince = () =>
  sql<number>`max(${sessions.updatedAt}, coalesce(${sessions.lastTurnEndedAt}, 0), coalesce(${sessions.userSendAt}, 0))`;

export const piIdleReleaseCandidateWhere = () =>
  and(
    eq(sessions.agentKind, 'pi'),
    inArray(sessions.status, ['active', 'archived']),
    or(
      and(eq(sessions.source, 'desktop'), isNull(sessions.hiddenAt)),
      inArray(sessions.source, ['plugin', 'bot', 'scheduler']),
    ),
    isNull(sessions.orcaRole),
    isNull(sessions.remoteHostId),
    isNull(sessions.agentDeviceId),
  );

export const DEFAULT_PI_IDLE_RELEASE_MINUTES = 30;

export const DEFAULT_PI_IDLE_SCAN_INTERVAL_MS = 5 * 60_000;

export interface PiIdleReleaseCandidate {
  id: string;
  idleSinceMs: number;
}

export interface PiIdleReleaseSession {
  readonly id: string;
  isTurnRunning(): boolean;
  listBackgroundTasks(): readonly unknown[];
  countPendingWakeContinuations(): number;
  manageAsyncUserQuestions: Session['manageAsyncUserQuestions'];
  closeIfIdle(): Promise<boolean>;
}

export function createPiIdleReleaseClose(
  maker: Pick<Maker, 'closeSessionIfCurrent'>,
  withCloseSuppressed: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>,
): (session: PiIdleReleaseSession) => Promise<boolean> {
  return (session) => withCloseSuppressed(session.id, async () => {
    const hasInFlightAnswer = session
      .manageAsyncUserQuestions({ action: 'list' })
      .questions?.some((q) => q.status === 'answer_in_flight');
    if (hasInFlightAnswer) return false;
    return await maker.closeSessionIfCurrent(session as Session, 'runtime-refresh', { onlyIfIdle: true }) === 'closed';
  });
}

export function createPiIdleReleaseCandidateQueries(
  getDbClient: () => Pick<DbClient, 'drizzle'>,
  listSessions: () => readonly Pick<Session, 'id' | 'agentKind'>[],
): Pick<
  PiIdleReleaseWatcherDeps,
  'listCandidates' | 'readIdleSinceMs'
> {
  return {
    listCandidates: async (idleBeforeMs) => {
      const ids = listSessions().filter(session => session.agentKind === 'pi').map(session => session.id);
      if (!ids.length) return [];
      const idleSince = piIdleReleaseIdleSince();
      const rows = await getDbClient()
        .drizzle
        .select({ id: sessions.id, idleSinceMs: idleSince })
        .from(sql`json_each(${JSON.stringify(ids)}) AS live`)
        .crossJoin(sessions)
        .where(and(eq(sessions.id, sql`live.value`), piIdleReleaseCandidateWhere(), sql`${idleSince} < ${idleBeforeMs}`));
      return rows.map((row) => ({ id: row.id, idleSinceMs: Number(row.idleSinceMs) }));
    },
    readIdleSinceMs: async (sessionId) => {
      const [row] = await getDbClient()
        .drizzle
        .select({ idleSinceMs: piIdleReleaseIdleSince() })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), piIdleReleaseCandidateWhere()))
        .limit(1);
      return row ? Number(row.idleSinceMs) : null;
    },
  };
}

export interface PiIdleReleaseTimer {
  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface PiIdleReleaseWatcherDeps {
  readIdleReleaseMinutes(): number;
  listCandidates(idleBeforeMs: number): Promise<readonly PiIdleReleaseCandidate[]>;
  getSession(sessionId: string): PiIdleReleaseSession | null;
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  hasPendingInput(sessionId: string): Promise<boolean>;
  readIdleSinceMs(sessionId: string): Promise<number | null>;
  hasScheduledAutoResume(sessionId: string): boolean;
  closeSession(session: PiIdleReleaseSession): Promise<boolean>;
  now(): number;
  timer: PiIdleReleaseTimer;
  log: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface PiIdleReleaseWatcher {
  start(): void;
  stop(): void;
  scanNow(): Promise<void>;
}

export function createPiIdleReleaseWatcher(
  deps: PiIdleReleaseWatcherDeps,
  scanIntervalMs = DEFAULT_PI_IDLE_SCAN_INTERVAL_MS,
): PiIdleReleaseWatcher {
  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let scanInFlight = false;
  let scanEpoch = 0;

  const scanNow = async (): Promise<void> => {
    if (scanInFlight) return;
    scanInFlight = true;
    const currentScanEpoch = scanEpoch;
    try {
      const idleReleaseMinutes = deps.readIdleReleaseMinutes();
      if (idleReleaseMinutes <= 0) return;

      const idleBeforeMs = deps.now() - idleReleaseMinutes * 60_000;
      const candidates = await deps.listCandidates(idleBeforeMs);
      if (currentScanEpoch !== scanEpoch) return;
      for (const candidate of candidates) {
        if (currentScanEpoch !== scanEpoch) return;
        try {
          await deps.withSessionLock(candidate.id, async () => {
            if (currentScanEpoch !== scanEpoch) return;
            const session = deps.getSession(candidate.id);
            if (!session) return;

            if (session.isTurnRunning()) return;
            if (session.listBackgroundTasks().length > 0) return;
            if (session.countPendingWakeContinuations() > 0) return;
            if (deps.hasScheduledAutoResume(candidate.id)) return;
            if (await deps.hasPendingInput(candidate.id)) return;
            if (currentScanEpoch !== scanEpoch) return;

            const asyncQuestions = session.manageAsyncUserQuestions({ action: 'list' }).questions ?? [];
            if (asyncQuestions.some((q) => q.status === 'answer_in_flight')) return;

            const idleSinceMs = await deps.readIdleSinceMs(candidate.id);
            if (idleSinceMs === null) return;
            if (currentScanEpoch !== scanEpoch) return;
            const latestIdleReleaseMinutes = deps.readIdleReleaseMinutes();
            if (latestIdleReleaseMinutes <= 0) return;
            const effectiveThresholdMin = asyncQuestions.length > 0
              ? resolveAsyncQuestionIdleReleaseMinutes(latestIdleReleaseMinutes)
              : latestIdleReleaseMinutes;
            if (
              session.manageAsyncUserQuestions({ action: 'list' }).questions?.some((q) => q.status === 'answer_in_flight')
            ) return;
            if (deps.now() - idleSinceMs < effectiveThresholdMin * 60_000) return;

            const released = await deps.closeSession(session);
            if (!released) return;

            deps.log.info('piIdleWatcher: released idle session', {
              sessionId: candidate.id,
              idleMs: Math.max(0, deps.now() - idleSinceMs),
              idleThresholdMin: effectiveThresholdMin,
            });
          });
        } catch (err) {
          deps.log.warn('piIdleWatcher: release session failed', {
            sessionId: candidate.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      deps.log.warn('piIdleWatcher: scan failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      scanInFlight = false;
    }
  };

  return {
    start() {
      scanEpoch += 1;
      if (timerHandle !== null) deps.timer.clearInterval(timerHandle);
      timerHandle = deps.timer.setInterval(() => {
        void scanNow();
      }, scanIntervalMs);
      deps.log.info('piIdleWatcher started');
    },
    stop() {
      scanEpoch += 1;
      if (timerHandle === null) return;
      deps.timer.clearInterval(timerHandle);
      timerHandle = null;
      deps.log.info('piIdleWatcher stopped');
    },
    scanNow,
  };
}
