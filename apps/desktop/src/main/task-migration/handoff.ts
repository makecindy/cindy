import type { TaskMoveBinding, TaskMoveLeft } from '@cindy/device-link';
import type { SkippedEntry } from './portableEntries';
import type { TaskMoveBindingBasis } from './moveBindingsBasisCore';

export type MigrationStage = 'preparing' | 'transferring' | 'complete' | 'cancelled';
export interface MigrationHandoff {
  id: string;
  sessionId: string;
  sourceDeviceId: string;
  targetDeviceId: string;
  targetSessionId: string;
  targetProject: string | null;
  workingDir: string;
  workers?: Array<{ sessionId: string; targetSessionId: string; workingDir: string }>;
  stage: MigrationStage;
  error?: string;
  errorPath?: string;
  errorSize?: { needed: number; limit: number };
  skipped?: { total: number; entries: SkippedEntry[] };
  move?: true;
  autoContinue?: boolean;
  wholeFolder?: true;
  noHistory?: true;
  files?: 'essential' | 'none';
  leaveChanging?: true;
  textOnly?: true;
  noImages?: true;
  packed?: { changesOnly?: true; partial?: true };
  mayCarryQueue?: true;
  carriesQueue?: true;
  left?: TaskMoveLeft;
  waitingForTurn?: number;
  waitingFor?: 'queue' | 'directory';
  targetDeviceName?: string;
  confirming?: true;
  pausedBindings?: TaskMoveBinding[];
  movedBindings?: TaskMoveBinding[];
  restoredBindings?: { schedules: string[]; goals: string[] };
  bindingBasis?: TaskMoveBindingBasis;
  finalized?: true;
}
export interface HandoffDependencies {
  save(record: MigrationHandoff): Promise<void>;
  prepare(record: MigrationHandoff): Promise<void>;
  import(record: MigrationHandoff): Promise<void>;
  cleanup(record: MigrationHandoff): Promise<void>;
  assertCurrent(): void;
}

export async function advanceHandoff(
  record: MigrationHandoff,
  deps: HandoffDependencies,
): Promise<void> {
  const transition = async (stage: MigrationStage) => {
    deps.assertCurrent();
    const next = {
      ...record,
      stage,
      error: undefined,
      errorPath: undefined,
      errorSize: undefined,
      confirming: undefined,
    };
    await deps.save(next);
    Object.assign(record, next);
    deps.assertCurrent();
  };
  deps.assertCurrent();
  if (record.stage === 'preparing') {
    await deps.prepare(record);
    await transition('transferring');
  }
  if (record.stage === 'transferring') {
    await deps.import(record);
    await deps.cleanup(record);
    await transition('complete');
  }
}

export function canCancelHandoff(record: MigrationHandoff): boolean {
  return record.stage === 'preparing' || record.stage === 'transferring';
}
