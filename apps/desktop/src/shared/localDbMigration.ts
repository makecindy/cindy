export const DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL =
  'local-db:migration:startup-progress-changed';

export type DbMigrationStartupPhase = 'backing-up' | 'migrating' | 'finalizing';

/**
 * Renderer-safe startup projection shown on SplashScreen during schema migration.
 * Intentionally omits database paths, backup paths, and migration filenames.
 */
export interface DbMigrationStartupProgress {
  phase: DbMigrationStartupPhase;
  /** Monotonic overall progress in [0, 100]. */
  progress: number;
  /** Copied database bytes during pre-migration backup. */
  copiedBytes: number;
  /** Estimated total database bytes being backed up (0 when unknown). */
  totalBytes: number;
  /** Number of schema migrations already applied in this run. */
  completedMigrations: number;
  /** Total pending schema migrations in this run. */
  totalMigrations: number;
  startedAt: number;
  updatedAt: number;
}
