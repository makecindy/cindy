import { app } from 'electron';
import originalFs from 'original-fs';
import { recycleManagedWorktree } from './managedRecycle';
import type { WorktreeRecycleRecord } from './recycleJournal';
import {
  auditRegisteredWorktrees as audit, WorktreeRecycleMaintenance as Maintenance,
  WORKTREE_RECYCLE_STARTUP_DELAY_MS, type WorktreeMaintenanceOptions,
} from './recycleMaintenanceCore';

export { releaseObsoleteRecoverySnapshots, WORKTREE_RECYCLE_STARTUP_DELAY_MS, type WorktreeMaintenanceOptions } from './recycleMaintenanceCore';

export class WorktreeRecycleMaintenance extends Maintenance {
  constructor(options: WorktreeMaintenanceOptions) {
    super(options, { recycleManagedWorktree, physicalFs: originalFs.promises });
  }
}

let maintenance: WorktreeRecycleMaintenance | null = null;

export function startWorktreeRecycleMaintenance(options: WorktreeMaintenanceOptions): void {
  maintenance ??= new WorktreeRecycleMaintenance(options);
  maintenance.options = options;
  void maintenance.start(WORKTREE_RECYCLE_STARTUP_DELAY_MS);
}

export function stopWorktreeRecycleMaintenance(): void {
  maintenance?.stop();
  maintenance = null;
}

export const auditRegisteredWorktrees = () => audit(() => app.getPath('userData'));
export const isWorktreeRecycleRetrySuspended = (record: WorktreeRecycleRecord) => maintenance?.isRetrySuspended(record) ?? false;
