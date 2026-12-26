import { HOST_DB_SLIMMING_STARTUP_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import type { DbSlimmingStartupPhase, DbSlimmingStartupProgress } from '../../shared/localDbMaintenance.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import {
  observeHostStartupProgress,
  postBoundStartupAction,
  readHostStartupProgress,
  type MigrationConfig,
  type StartupProgressFrame,
} from './hostMigrationProgress.js';

export interface DbSlimmingStartupScope {
  readonly owner: string;
  readonly generation: number;
  readonly realm: string | null;
}

export type DbSlimmingStartupFrame = StartupProgressFrame<DbSlimmingStartupProgress>;

export type DbSlimmingStartupScopeCheck = (scope: DbSlimmingStartupScope, instanceId: string) => boolean | AbortSignal;

export type HostDbSlimmingStartupCancel = 'cancelled' | 'not-cancellable' | 'not-running';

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

export function validDbSlimmingStartupProgress(
  p: DbSlimmingStartupProgress | null,
): p is DbSlimmingStartupProgress | null {
  return (
    p === null
    || (p != null
      && typeof p.requestId === 'string'
      && p.requestId.length > 0
      && Object.prototype.hasOwnProperty.call(PHASES, p.phase)
      && typeof p.cancellable === 'boolean'
      && Number.isFinite(p.progress)
      && p.progress >= 0
      && p.progress <= 100
      && [p.startedAt, p.updatedAt, p.estimatedTotalMs].every(n => Number.isSafeInteger(n) && n >= 0)
      && p.updatedAt >= p.startedAt)
  );
}

const DB_SLIMMING_STARTUP_OPTIONS = {
  route,
  allowNullRealm: true,
  validProgress: validDbSlimmingStartupProgress,
} as const;

export function readHostDbSlimmingStartup(
  config: MigrationConfig,
  signal: AbortSignal,
  current: DbSlimmingStartupScopeCheck,
): Promise<DbSlimmingStartupProgress | null> {
  return readHostStartupProgress(DB_SLIMMING_STARTUP_OPTIONS, config, signal, current);
}

export function observeHostDbSlimmingStartup(
  config: MigrationConfig,
  signal: AbortSignal,
  current: DbSlimmingStartupScopeCheck,
  send: (frame: DbSlimmingStartupFrame) => void,
): Promise<void> {
  let seq = 0;
  return observeHostStartupProgress(DB_SLIMMING_STARTUP_OPTIONS, config, signal, current, frame => {
    send({ ...frame, seq: ++seq });
  });
}

export async function cancelHostDbSlimmingStartup(
  config: MigrationConfig,
  signal: AbortSignal,
  current: (scope: DbSlimmingStartupScope, instanceId: string) => boolean,
  jobId: string,
): Promise<HostDbSlimmingStartupCancel> {
  const reply = await postBoundStartupAction(DB_SLIMMING_STARTUP_OPTIONS, config, signal, current, {
    path: route.cancel,
    body: scope => ({ jobId, owner: scope.owner, generation: scope.generation }),
  });
  if (reply === null || reply.status === 409) return 'not-running';
  if (reply.status === 403) throw createIpcError('PERMISSION_DENIED', 'Startup cleanup cancel was refused');
  const cancelled = (reply.body as { cancelled?: unknown } | null)?.cancelled;
  if (reply.status !== 200 || typeof cancelled !== 'boolean') {
    throw createIpcError('CONNECTION_FAILED', 'Startup cleanup cancel failed');
  }
  return cancelled ? 'cancelled' : 'not-cancellable';
}
