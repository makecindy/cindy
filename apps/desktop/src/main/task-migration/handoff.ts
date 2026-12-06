import type { TaskMoveBinding } from '@cindy/device-link';
import type { SkippedEntry } from './portableEntries';

/** Resumable copy or move progress. A copy never retires the source task; a move does. */
export type MigrationStage = 'preparing' | 'transferring' | 'complete' | 'cancelled';
export interface MigrationHandoff {
  id: string;
  sessionId: string;
  sourceDeviceId: string;
  targetDeviceId: string;
  targetSessionId: string;
  targetProject: string | null;
  workingDir: string;
  /** One copy record tracks the entire team; members never advance independently. */
  workers?: Array<{ sessionId: string; targetSessionId: string; workingDir: string }>;
  stage: MigrationStage;
  error?: string;
  /** Project-relative entry that caused `error`, when one entry is to blame. */
  errorPath?: string;
  /** Bytes needed vs the limit, when `error` is a size failure. */
  errorSize?: { needed: number; limit: number };
  /** Entries the prepared copy leaves behind; `entries` is capped, `total` is not. */
  skipped?: { total: number; entries: SkippedEntry[] };
  /**
   * A move, not a copy: the source takes no input from packing on and is read-only once the
   * target has it (moveFence.ts). Absent on copies, including those made by older versions.
   */
  move?: true;
  /** The target starts the first turn by itself. */
  autoContinue?: boolean;
  /**
   * The target could not get the repository from its remote, so this move sends the whole
   * folder rather than only the changes (gitMove.ts).
   */
  wholeFolder?: true;
  /**
   * Accepted while a turn ran: when (ms) it was accepted. The move packs once that turn ends,
   * unless the user wrote or queued something since, which keeps the task here.
   */
  waitingForTurn?: number;
  targetDeviceName?: string;
  /** The move failed after the target may have committed; see TaskMigrationView.confirming. */
  confirming?: true;
  /** Bindings paused on this computer when the move completed, for the hint on the old task. */
  pausedBindings?: TaskMoveBinding[];
  /** Bindings that went along with the task (set up again on the target, removed here). */
  movedBindings?: TaskMoveBinding[];
  /** What the target reported setting up again, for finalizeMove to remove here. */
  restoredBindings?: { schedules: string[]; goals: string[] };
  /** The completed move left its divider and paused this computer's bindings. */
  finalized?: true;
}
export interface HandoffDependencies {
  save(record: MigrationHandoff): Promise<void>;
  prepare(record: MigrationHandoff): Promise<void>;
  import(record: MigrationHandoff): Promise<void>;
  cleanup(record: MigrationHandoff): Promise<void>;
  assertCurrent(): void;
}

/** Every stage is replayable. Target import is idempotent by id and leaves the source task untouched. */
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
  // Abandon only source staging. Never roll back a target that may have committed.
  // A running copy is cancelled only before the target starts receiving it.
  return record.stage === 'preparing' || record.stage === 'transferring';
}
