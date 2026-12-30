import { HOST_WORKSPACE_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import type { WorkspaceMigrationStartupProgress } from '../../shared/workspaceMigration.js';
import {
  observeHostStartupProgress,
  readHostStartupProgress,
  type MigrationConfig,
  type StartupProgressFrame,
} from '../localDb/hostMigrationProgress.js';

export interface WorkspaceMigrationScope {
  readonly owner: string;
  readonly generation: number;
  readonly realm: string | null;
}

export type WorkspaceMigrationFrame = StartupProgressFrame<WorkspaceMigrationStartupProgress>;

export type WorkspaceMigrationScopeCheck = (
  scope: WorkspaceMigrationScope,
  instanceId: string,
) => boolean | AbortSignal;

const VALID_PHASES = new Set(['preparing', 'copying', 'verifying', 'switching', 'cleaning']);

export function validWorkspaceMigrationProgress(
  p: WorkspaceMigrationStartupProgress | null,
): p is WorkspaceMigrationStartupProgress | null {
  return (
    p === null
    || (p != null
      && typeof p.requestId === 'string'
      && p.requestId.length > 0
      && VALID_PHASES.has(p.phase)
      && Number.isFinite(p.progress)
      && p.progress >= 0
      && p.progress <= 100
      && [p.copiedBytes, p.totalBytes, p.currentIndex, p.totalCount, p.startedAt, p.updatedAt].every(
        n => Number.isSafeInteger(n) && n >= 0,
      )
      && p.currentIndex >= 1
      && p.currentIndex <= p.totalCount
      && p.updatedAt >= p.startedAt)
  );
}

const WORKSPACE_PROGRESS_OPTIONS = {
  route,
  allowNullRealm: true,
  validProgress: validWorkspaceMigrationProgress,
} as const;

export function readHostWorkspaceMigration(
  config: MigrationConfig,
  signal: AbortSignal,
  current: WorkspaceMigrationScopeCheck,
  receive?: (frame: WorkspaceMigrationFrame) => void,
): Promise<WorkspaceMigrationStartupProgress | null> {
  return readHostStartupProgress(WORKSPACE_PROGRESS_OPTIONS, config, signal, current, receive);
}

export function observeHostWorkspaceMigration(
  config: MigrationConfig,
  signal: AbortSignal,
  current: WorkspaceMigrationScopeCheck,
  send: (frame: WorkspaceMigrationFrame) => void,
): Promise<void> {
  let seq = 0;
  return observeHostStartupProgress(WORKSPACE_PROGRESS_OPTIONS, config, signal, current, frame => {
    send({ ...frame, seq: ++seq });
  });
}
