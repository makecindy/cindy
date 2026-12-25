import { HOST_DB_SLIMMING_STARTUP_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  cancelDbSlimmingStartupJob,
  readDbSlimmingStartupProgress,
  subscribeDbSlimmingStartupProgress,
} from '../../../../desktop/src/main/localDb/dbSlimmingStartupState.js';
import type { DbSlimmingStartupPhase, DbSlimmingStartupProgress } from '../../../../desktop/src/shared/localDbMaintenance.js';
import { createStartupProgressChannel } from './workspaceStartupProgressCore.js';

export interface DbSlimmingStartupProgressScope {
  readonly owner: string;
  readonly realm: string | null;
  readonly generation: number;
}

const PHASES: Record<DbSlimmingStartupPhase, true> = {
  preparing: true,
  'backing-up': true,
  copying: true,
  cleaning: true,
  compacting: true,
  verifying: true,
  finalizing: true,
  cancelling: true,
};
const VALID_PHASES = new Set(Object.keys(PHASES));

export function normalizeDbSlimmingStartupProgress(
  progress: DbSlimmingStartupProgress | null,
): DbSlimmingStartupProgress | null {
  if (progress === null) return null;
  const { requestId, phase, progress: value, cancellable, startedAt, updatedAt, estimatedTotalMs } = progress;
  if (
    typeof requestId !== 'string'
    || !requestId
    || !VALID_PHASES.has(phase)
    || typeof cancellable !== 'boolean'
    || !Number.isFinite(value)
    || value < 0
    || value > 100
    || ![startedAt, updatedAt, estimatedTotalMs].every(n => Number.isSafeInteger(n) && n >= 0)
    || updatedAt < startedAt
  ) {
    return null;
  }
  return { requestId, phase, progress: value, cancellable, startedAt, updatedAt, estimatedTotalMs };
}

export function createDbSlimmingStartupProgress() {
  return createStartupProgressChannel<DbSlimmingStartupProgressScope, DbSlimmingStartupProgress>({
    route,
    subscribe: listener => subscribeDbSlimmingStartupProgress(() => listener()),
    captureReader: scope => () => readDbSlimmingStartupProgress(scope.owner),
    normalize: normalizeDbSlimmingStartupProgress,
    cancel: { path: route.cancel, run: (scope, jobId) => cancelDbSlimmingStartupJob(scope.owner, jobId) },
  });
}
