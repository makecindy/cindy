import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Maker, Session } from '@cindy/maker-core';
import { orcaTeams, orcaWorkers, sessions } from '../localDb/schema.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { resolveAsyncQuestionIdleReleaseMinutes } from './claudeIdleReleaseWatcher.js';

export const ORCA_IDLE_RELEASE_STATUSES = ['idle', 'running', 'done', 'error'] as const;

export type OrcaIdleReleaseStatus = (typeof ORCA_IDLE_RELEASE_STATUSES)[number];

export interface OrcaIdleReleaseCandidate {
  id: string;
  sessionId: string;
  leadSessionId: string;
  status: OrcaIdleReleaseStatus;
  idleSince: number | null;
  updatedAt: number;
  lastActiveAt: number;
}

export interface OrcaIdleReleaseSession {
  readonly sdkSessionId: string;
  readonly remoteHostId?: string | null;
  readonly agentDeviceId?: string | null;
  getStatus(): string;
  hasStartedClosing(): boolean;
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
  hasLiveBackgroundWork(): Promise<boolean>;
  listBackgroundTasks(): readonly unknown[];
  countPendingWakeContinuations(): number;
  canResumeAfterClose(): boolean;
  manageAsyncUserQuestions: Session['manageAsyncUserQuestions'];
}

export interface OrcaIdleReleaseTimer {
  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface OrcaIdleReleaseWatcherDeps {
  readIdleReleaseMinutes(): number | Promise<number>;
  listCandidates(activeBefore: number): Promise<readonly OrcaIdleReleaseCandidate[]>;
  readCandidate(workerId: string): Promise<OrcaIdleReleaseCandidate | null>;
  getSession(sessionId: string): OrcaIdleReleaseSession | null;
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  hasPendingInput(sessionId: string): Promise<boolean>;
  isHostBusy(sessionId: string): boolean;
  markReleased(candidate: OrcaIdleReleaseCandidate, releasedAt: number): Promise<boolean>;
  touchWorker(candidate: OrcaIdleReleaseCandidate, updatedAt: number): Promise<void>;
  closeSession(sessionId: string): Promise<boolean>;
  broadcastWorkerChanged(leadSessionId: string): void;
  now(): number;
  timer: OrcaIdleReleaseTimer;
  log: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface OrcaIdleReleaseWatcher {
  start(): void;
  stop(): void;
  scanNow(): Promise<void>;
}

const DEFAULT_SCAN_INTERVAL_MS = 60_000;

const workerLastActiveAt = () => sql<number>`max(${orcaWorkers.updatedAt}, ${sessions.updatedAt}, coalesce(${sessions.lastTurnEndedAt}, 0), coalesce(${sessions.userSendAt}, 0))`;

export function createOrcaIdleReleaseWorkerStore(
  getDbClient: () => Pick<DbClient, 'drizzle' | 'exec'>,
  listSessions: () => readonly Pick<Session, 'id'>[],
): Pick<OrcaIdleReleaseWatcherDeps, 'listCandidates' | 'readCandidate' | 'markReleased' | 'touchWorker'> {
  const selectLocalActiveWorkers = (query: { workerId: string } | { sessionIds: string[]; activeBefore: number }) => {
    const lastActiveAt = workerLastActiveAt();
    const select = getDbClient().drizzle
      .select({
        id: orcaWorkers.id,
        sessionId: orcaWorkers.sessionId,
        leadSessionId: orcaTeams.leadSessionId,
        status: orcaWorkers.status,
        idleSince: orcaWorkers.idleSince,
        updatedAt: orcaWorkers.updatedAt,
        lastActiveAt,
      });
    const workers = 'workerId' in query
      ? select.from(orcaWorkers)
      : select.from(sql`json_each(${JSON.stringify(query.sessionIds)}) AS live`).crossJoin(orcaWorkers);
    return workers
      .crossJoin(orcaTeams)
      .crossJoin(sessions)
      .where(and(
        'workerId' in query ? eq(orcaWorkers.id, query.workerId) : and(
          eq(orcaWorkers.sessionId, sql`live.value`),
          isNull(orcaWorkers.idleSince),
          inArray(orcaWorkers.status, ORCA_IDLE_RELEASE_STATUSES),
          sql`${lastActiveAt} < ${query.activeBefore}`,
        ),
        eq(orcaTeams.id, orcaWorkers.teamId),
        eq(sessions.id, orcaWorkers.sessionId),
        eq(orcaTeams.status, 'active'),
        eq(sessions.status, 'active'),
        isNull(orcaWorkers.executionDeviceId),
        isNull(sessions.agentDeviceId),
        isNull(sessions.remoteHostId),
      ));
  };
  type WorkerRow = Awaited<ReturnType<typeof selectLocalActiveWorkers>>[number];
  const toCandidate = (row: WorkerRow): OrcaIdleReleaseCandidate => ({ ...row, lastActiveAt: Number(row.lastActiveAt) });
  return {
    listCandidates: async (activeBefore) => {
      const sessionIds = listSessions().map(session => session.id);
      if (!sessionIds.length) return [];
      return (await selectLocalActiveWorkers({ sessionIds, activeBefore })).map(toCandidate);
    },
    readCandidate: async (workerId) => {
      const [row] = await selectLocalActiveWorkers({ workerId }).limit(1);
      return row ? toCandidate(row) : null;
    },
    markReleased: async (candidate, releasedAt) => (await getDbClient().exec(
      `UPDATE orca_workers
       SET status = CASE WHEN status = 'error' THEN 'error' ELSE 'idle' END, idle_since = ?, updated_at = ?
       WHERE id = ? AND status = ? AND idle_since IS NULL AND updated_at = ?`,
      [releasedAt, releasedAt, candidate.id, candidate.status, candidate.updatedAt],
    )).changes === 1,
    touchWorker: async (candidate, updatedAt) => {
      await getDbClient().exec(
        'UPDATE orca_workers SET updated_at = ? WHERE id = ? AND idle_since IS NULL AND updated_at = ?',
        [updatedAt, candidate.id, candidate.updatedAt],
      );
    },
  };
}

export function createOrcaIdleRuntimeClose(
  maker: Pick<Maker, 'getSession' | 'closeSessionIfCurrent'>,
  withCloseSuppressed: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>,
): OrcaIdleReleaseWatcherDeps['closeSession'] {
  return async (sessionId) => {
    const session = maker.getSession(sessionId);
    if (!session) return false;
    if (session.hasStartedClosing() && session.getStatus() === 'error') {
      return await maker.closeSessionIfCurrent(session, 'runtime-refresh') === 'closed';
    }
    return await withCloseSuppressed(sessionId, async () =>
      await maker.closeSessionIfCurrent(session, 'runtime-refresh', { onlyIfIdle: true }) === 'closed');
  };
}

function isReleaseStatus(status: string): status is OrcaIdleReleaseStatus {
  return ORCA_IDLE_RELEASE_STATUSES.some((candidate) => candidate === status);
}

type WorkerActivity = 'busy' | 'pending-question' | 'idle';

const releaseThresholdMinutes = (minutes: number, activity: WorkerActivity) =>
  activity === 'pending-question' ? resolveAsyncQuestionIdleReleaseMinutes(minutes) : minutes;

export function createOrcaIdleReleaseWatcher(
  deps: OrcaIdleReleaseWatcherDeps,
  scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS,
): OrcaIdleReleaseWatcher {
  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let scanInFlight = false;
  let epoch = 0;

  const activity = (sessionId: string, session: OrcaIdleReleaseSession): WorkerActivity => {
    const status = session.getStatus();
    if (status === 'error' && session.hasStartedClosing()) return 'idle';
    if ((status !== 'active' && status !== 'error') || !session.sdkSessionId || session.sdkSessionId === '<pending>'
      || session.isTurnRunning() || session.listBackgroundTasks().length > 0
      || session.countPendingWakeContinuations() > 0 || !session.canResumeAfterClose()
      || deps.isHostBusy(sessionId)) return 'busy';
    if (status === 'error') return 'idle';
    const questions = session.manageAsyncUserQuestions({ action: 'list' }).questions ?? [];
    if (questions.some((question) => question.status === 'answer_in_flight')) return 'busy';
    return questions.length > 0 ? 'pending-question' : 'idle';
  };

  const scanNow = async (): Promise<void> => {
    if (scanInFlight) return;
    scanInFlight = true;
    const scanEpoch = epoch;
    try {
      const idleReleaseMinutes = await deps.readIdleReleaseMinutes();
      if (!Number.isFinite(idleReleaseMinutes) || idleReleaseMinutes <= 0 || scanEpoch !== epoch) return;

      const threshold = deps.now() - idleReleaseMinutes * 60_000;
      const candidates = await deps.listCandidates(threshold);
      for (const candidate of candidates) {
        if (scanEpoch !== epoch) return;
        if (candidate.idleSince !== null || !isReleaseStatus(candidate.status)) continue;

        try {
          await deps.withSessionLock(candidate.sessionId, async () => {
            if (scanEpoch !== epoch) return;
            const session = deps.getSession(candidate.sessionId);
            if (!session || session.remoteHostId || session.agentDeviceId) return;
            const generation = session.getTurnGeneration();
            const defer = () => deps.touchWorker(candidate, deps.now());
            const idleLongEnough = (minutes: number, current: WorkerActivity, lastActiveAt = candidate.lastActiveAt) =>
              Number.isFinite(minutes) && minutes > 0
              && deps.now() - lastActiveAt >= releaseThresholdMinutes(minutes, current) * 60_000;

            const observed = activity(candidate.sessionId, session);
            if (observed === 'busy' || await session.hasLiveBackgroundWork()) return await defer();
            if (!idleLongEnough(idleReleaseMinutes, observed)) return;
            if (await deps.hasPendingInput(candidate.sessionId)) return await defer();

            const latestMinutes = await deps.readIdleReleaseMinutes();
            const latest = await deps.readCandidate(candidate.id);
            if (!latest || latest.idleSince !== null || latest.sessionId !== candidate.sessionId
              || latest.status !== candidate.status || latest.updatedAt !== candidate.updatedAt
              || !idleLongEnough(latestMinutes, observed, latest.lastActiveAt) || scanEpoch !== epoch
              || deps.getSession(candidate.sessionId) !== session || session.getTurnGeneration() !== generation
              || activity(candidate.sessionId, session) !== observed) return;
            const thresholdMin = releaseThresholdMinutes(latestMinutes, observed);
            if (!await deps.closeSession(candidate.sessionId)) return await defer();

            const releasedAt = deps.now();
            const marked = await deps.markReleased(candidate, releasedAt);
            if (!marked) return;

            deps.log.info('idleWatcher: released worker', {
              workerId: candidate.id,
              sessionId: candidate.sessionId,
              idleThresholdMin: thresholdMin,
            });
            deps.broadcastWorkerChanged(candidate.leadSessionId);
          });
        } catch (err) {
          deps.log.warn('idleWatcher: release worker failed', {
            workerId: candidate.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      deps.log.warn('idleWatcher: scan failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      scanInFlight = false;
    }
  };

  return {
    start() {
      if (timerHandle !== null) deps.timer.clearInterval(timerHandle);
      timerHandle = deps.timer.setInterval(() => {
        void scanNow();
      }, scanIntervalMs);
      deps.log.info('idleWatcher started');
    },
    stop() {
      epoch += 1;
      if (timerHandle === null) return;
      deps.timer.clearInterval(timerHandle);
      timerHandle = null;
      deps.log.info('idleWatcher stopped');
    },
    scanNow,
  };
}
