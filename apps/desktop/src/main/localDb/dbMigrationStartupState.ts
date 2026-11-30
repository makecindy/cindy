import type {
  DbMigrationStartupPhase,
  DbMigrationStartupProgress,
} from '../../shared/localDbMigration';

/**
 * Databases at or above this size take noticeable time to back up, so show
 * startup migration progress immediately without waiting for the reveal delay.
 */
export const DB_MIGRATION_IMMEDIATE_REVEAL_BYTES = 32 * 1024 * 1024;
/** Small databases normally finish migrating in <100ms; delay reveal to avoid a 1-frame flash. */
const DEFAULT_SMALL_DB_REVEAL_DELAY_MS = 300;
/** Minimum interval between backup byte updates when integer progress has not advanced. */
const PROGRESS_EMIT_THROTTLE_MS = 150;

type ProgressListener = (progress: DbMigrationStartupProgress | null) => void;

export interface BeginDbMigrationStartupProgressOptions {
  totalBytes: number;
  totalMigrations: number;
  /** Override reveal delay (ms). Defaults to 0 for large DBs and 300ms for small DBs. */
  revealDelayMs?: number;
  now?: () => number;
}

export interface DbMigrationStartupProgressPatch {
  phase?: DbMigrationStartupPhase;
  progress?: number;
  copiedBytes?: number;
  totalBytes?: number;
  completedMigrations?: number;
}

export interface DbMigrationStartupProgressJob {
  update(patch: DbMigrationStartupProgressPatch): void;
  finish(): void;
}

interface ActiveMigrationJob {
  state: DbMigrationStartupProgress;
  revealed: boolean;
  lastEmittedAt: number;
  lastEmittedProgress: number;
  lastEmittedPhase: DbMigrationStartupPhase;
  lastEmittedCompletedMigrations: number;
  revealTimer: ReturnType<typeof setTimeout> | null;
}

let activeJob: ActiveMigrationJob | null = null;
const listeners = new Set<ProgressListener>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function emit(progress: DbMigrationStartupProgress | null): void {
  for (const listener of listeners) {
    try {
      listener(progress ? { ...progress } : null);
    } catch {
      // Presentation listeners must never interfere with database migration.
    }
  }
}

export function beginDbMigrationStartupProgress(
  options: BeginDbMigrationStartupProgressOptions,
): DbMigrationStartupProgressJob {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const totalBytes = Math.max(0, Math.round(options.totalBytes));
  const totalMigrations = Math.max(1, Math.round(options.totalMigrations));
  const revealDelayMs =
    options.revealDelayMs ??
    (totalBytes >= DB_MIGRATION_IMMEDIATE_REVEAL_BYTES ? 0 : DEFAULT_SMALL_DB_REVEAL_DELAY_MS);

  if (activeJob?.revealTimer) {
    clearTimeout(activeJob.revealTimer);
  }

  const job: ActiveMigrationJob = {
    state: {
      phase: 'backing-up',
      progress: 0,
      copiedBytes: 0,
      totalBytes,
      completedMigrations: 0,
      totalMigrations,
      startedAt,
      updatedAt: startedAt,
    },
    revealed: revealDelayMs <= 0,
    lastEmittedAt: startedAt,
    lastEmittedProgress: 0,
    lastEmittedPhase: 'backing-up',
    lastEmittedCompletedMigrations: 0,
    revealTimer: null,
  };
  activeJob = job;

  const publishCurrent = (timestamp: number): void => {
    job.lastEmittedAt = timestamp;
    job.lastEmittedProgress = job.state.progress;
    job.lastEmittedPhase = job.state.phase;
    job.lastEmittedCompletedMigrations = job.state.completedMigrations;
    emit(job.state);
  };

  if (job.revealed) {
    publishCurrent(startedAt);
  } else {
    job.revealTimer = setTimeout(() => {
      job.revealTimer = null;
      if (activeJob !== job) return;
      job.revealed = true;
      publishCurrent(now());
    }, revealDelayMs);
    if (typeof job.revealTimer === 'object' && 'unref' in job.revealTimer) {
      job.revealTimer.unref();
    }
  }

  let finished = false;
  return {
    update(patch) {
      if (finished || activeJob !== job) return;
      const updatedAt = now();
      if (patch.phase !== undefined) {
        job.state.phase = patch.phase;
      }
      if (patch.progress !== undefined && Number.isFinite(patch.progress)) {
        job.state.progress = clamp(Math.max(job.state.progress, Math.round(patch.progress)), 0, 100);
      }
      if (patch.totalBytes !== undefined && Number.isFinite(patch.totalBytes)) {
        job.state.totalBytes = Math.max(0, Math.round(patch.totalBytes));
      }
      if (patch.copiedBytes !== undefined && Number.isFinite(patch.copiedBytes)) {
        const capped =
          job.state.totalBytes > 0
            ? Math.min(job.state.totalBytes, Math.max(0, Math.round(patch.copiedBytes)))
            : Math.max(0, Math.round(patch.copiedBytes));
        job.state.copiedBytes = Math.max(job.state.copiedBytes, capped);
      }
      if (patch.completedMigrations !== undefined && Number.isFinite(patch.completedMigrations)) {
        job.state.completedMigrations = clamp(
          Math.max(job.state.completedMigrations, Math.round(patch.completedMigrations)),
          0,
          job.state.totalMigrations,
        );
      }
      job.state.updatedAt = updatedAt;

      if (!job.revealed) return;

      const phaseChanged = job.state.phase !== job.lastEmittedPhase;
      const stepChanged = job.state.completedMigrations !== job.lastEmittedCompletedMigrations;
      const progressAdvanced = job.state.progress !== job.lastEmittedProgress;
      const throttleElapsed = updatedAt - job.lastEmittedAt >= PROGRESS_EMIT_THROTTLE_MS;
      if (phaseChanged || stepChanged || progressAdvanced || throttleElapsed) {
        publishCurrent(updatedAt);
      }
    },
    finish() {
      if (finished) return;
      finished = true;
      if (job.revealTimer) {
        clearTimeout(job.revealTimer);
        job.revealTimer = null;
      }
      if (activeJob !== job) return;
      const wasRevealed = job.revealed;
      activeJob = null;
      if (wasRevealed) {
        emit(null);
      }
    },
  };
}

export function getDbMigrationStartupProgress(): DbMigrationStartupProgress | null {
  if (!activeJob || !activeJob.revealed) return null;
  return { ...activeJob.state };
}

export function subscribeDbMigrationStartupProgress(listener: ProgressListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
