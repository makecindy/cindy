import type { Maker } from '@cindy/maker-core';

export const ORCA_IDLE_RELEASE_STATUSES = ['idle', 'running', 'done', 'error'] as const;

export type OrcaIdleReleaseStatus = (typeof ORCA_IDLE_RELEASE_STATUSES)[number];

export interface OrcaIdleReleaseCandidate {
  id: string;
  sessionId: string;
  leadSessionId: string;
  status: OrcaIdleReleaseStatus;
  idleSince: number | null;
  updatedAt: number;
}

export interface OrcaIdleReleaseSession {
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
  hasLiveBackgroundWork(): Promise<boolean>;
}

export interface OrcaIdleReleaseTimer {
  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface OrcaIdleReleaseWatcherDeps {
  readIdleReleaseMinutes(): number;
  listCandidates(updatedBefore: number): Promise<readonly OrcaIdleReleaseCandidate[]>;
  getSession(sessionId: string): OrcaIdleReleaseSession | null;
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  hasPendingInput(sessionId: string): Promise<boolean>;
  markReleased(candidate: OrcaIdleReleaseCandidate, releasedAt: number): Promise<boolean>;
  touchWorker(workerId: string, updatedAt: number): Promise<void>;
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

export function createOrcaIdleRuntimeClose(
  maker: Pick<Maker, 'getSession' | 'closeSessionIfCurrent'>,
): OrcaIdleReleaseWatcherDeps['closeSession'] {
  return async (sessionId) => {
    const session = maker.getSession(sessionId);
    if (!session) return false;
    const retryFailedClose = session.hasStartedClosing() && session.getStatus() === 'error';
    return await maker.closeSessionIfCurrent(session, 'requested',
      retryFailedClose ? undefined : { onlyIfIdle: true }) === 'closed';
  };
}

function isReleaseStatus(status: string): status is OrcaIdleReleaseStatus {
  return ORCA_IDLE_RELEASE_STATUSES.some((candidate) => candidate === status);
}

export function createOrcaIdleReleaseWatcher(
  deps: OrcaIdleReleaseWatcherDeps,
  scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS,
): OrcaIdleReleaseWatcher {
  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let scanInFlight = false;

  const scanNow = async (): Promise<void> => {
    if (scanInFlight) return;
    scanInFlight = true;
    try {
      const idleReleaseMinutes = deps.readIdleReleaseMinutes();
      if (idleReleaseMinutes <= 0) return;

      const threshold = deps.now() - idleReleaseMinutes * 60_000;
      const candidates = await deps.listCandidates(threshold);
      for (const candidate of candidates) {
        if (candidate.idleSince !== null || !isReleaseStatus(candidate.status)) continue;

        try {
          await deps.withSessionLock(candidate.sessionId, async () => {
            const session = deps.getSession(candidate.sessionId);
            if (!session) return;
            const generation = session.getTurnGeneration();

            if (session.isTurnRunning() || await session.hasLiveBackgroundWork()) {
              await deps.touchWorker(candidate.id, deps.now());
              return;
            }

            if (await deps.hasPendingInput(candidate.sessionId)) {
              await deps.touchWorker(candidate.id, deps.now());
              return;
            }

            if (deps.getSession(candidate.sessionId) !== session
              || session.getTurnGeneration() !== generation) return;
            if (!await deps.closeSession(candidate.sessionId)) {
              await deps.touchWorker(candidate.id, deps.now());
              return;
            }

            const releasedAt = deps.now();
            const marked = await deps.markReleased(candidate, releasedAt);
            if (!marked) return;

            deps.log.info('idleWatcher: released worker', {
              workerId: candidate.id,
              sessionId: candidate.sessionId,
              idleThresholdMin: idleReleaseMinutes,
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
      if (timerHandle === null) return;
      deps.timer.clearInterval(timerHandle);
      timerHandle = null;
      deps.log.info('idleWatcher stopped');
    },
    scanNow,
  };
}
