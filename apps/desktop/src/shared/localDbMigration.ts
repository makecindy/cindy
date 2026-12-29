export const DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL =
  'local-db:migration:startup-progress-changed';

export const DB_MIGRATION_IMMEDIATE_REVEAL_BYTES = 32 * 1024 * 1024;
export const DB_MIGRATION_SMALL_DB_REVEAL_DELAY_MS = 300;

export type DbMigrationStartupPhase = 'backing-up' | 'migrating' | 'finalizing';

export interface DbMigrationStartupProgress {
  phase: DbMigrationStartupPhase;
  progress: number;
  copiedBytes: number;
  totalBytes: number;
  completedMigrations: number;
  totalMigrations: number;
  startedAt: number;
  updatedAt: number;
}

export interface MigrationFrame {
  seq: number;
  done: boolean;
  unavailable?: boolean;
  waiting?: boolean;
  progress: DbMigrationStartupProgress | null;
}

export type ObserveHostMigration = (receive: (frame: MigrationFrame) => void) => () => void;
