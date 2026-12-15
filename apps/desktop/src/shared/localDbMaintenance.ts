export const DB_SLIMMING_ARCHIVE_AGE_OPTIONS = ['1-day', '3-days', '7-days', 1, 3, 6] as const;
export type DbSlimmingArchiveAge = (typeof DB_SLIMMING_ARCHIVE_AGE_OPTIONS)[number];
export const DB_SLIMMING_DEFAULT_ARCHIVE_AGE: DbSlimmingArchiveAge = '7-days';
export const DB_SLIMMING_SHORT_ARCHIVE_AGES = ['1-day', '3-days'] as const satisfies readonly DbSlimmingArchiveAge[];
export const DB_SLIMMING_SCOPES = ['all', 'automation'] as const;
export type DbSlimmingScope = (typeof DB_SLIMMING_SCOPES)[number];
export const DB_SLIMMING_DEFAULT_SCOPE: DbSlimmingScope = 'all';
export const DB_SLIMMING_MAX_WORKING_DIRS = 50;
export const DB_SLIMMING_MAX_WORKING_DIR_LENGTH = 32_767;
export const DB_SLIMMING_MAX_PROJECTS = 50;
export const DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL =
  'local-db:maintenance:startup-progress-changed';

export function isDbSlimmingArchiveAge(value: unknown): value is DbSlimmingArchiveAge {
  return DB_SLIMMING_ARCHIVE_AGE_OPTIONS.includes(value as DbSlimmingArchiveAge);
}

export function isShortDbSlimmingArchiveAge(value: unknown): boolean {
  return (DB_SLIMMING_SHORT_ARCHIVE_AGES as readonly unknown[]).includes(value);
}

export function isDbSlimmingScope(value: unknown): value is DbSlimmingScope {
  return DB_SLIMMING_SCOPES.includes(value as DbSlimmingScope);
}

export function isDbSlimmingWorkingDirList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= DB_SLIMMING_MAX_WORKING_DIRS &&
    value.every(
      (workingDir) =>
        typeof workingDir === 'string' &&
        workingDir.length > 0 &&
        workingDir.length <= DB_SLIMMING_MAX_WORKING_DIR_LENGTH,
    ) &&
    new Set(value).size === value.length
  );
}

export type DbSlimmingBackupLocation = 'database-directory' | 'custom-directory';

export interface DbSlimmingScanInput {
  archiveAgeMonths: DbSlimmingArchiveAge;
  includeActiveTasks?: boolean;
  scope?: DbSlimmingScope;
  includeCompanionTasks?: boolean;
  workingDirs?: string[];
}

export interface DbSlimmingProjectSummary {
  workingDir: string;
  taskCount: number;
  messageCount: number;
}

export interface DbSlimmingScanResult {
  scanId: string;
  archiveAgeMonths: DbSlimmingArchiveAge;
  includeActiveTasks: boolean;
  scope: DbSlimmingScope;
  includeCompanionTasks: boolean;
  workingDirs: string[];
  scannedAt: number;
  archivedBeforeMs: number;
  activeTaskCount: number;
  deletedTaskCount: number;
  archivedTaskCount: number;
  automationTaskCount: number;
  protectedCompanionTaskCount: number;
  messageCount: number;
  estimatedMessageBytes: number;
  projects: DbSlimmingProjectSummary[];
  databaseBytes: number;
  temporaryBytesRequired: number;
  databaseVolumeFreeBytes: number | null;
}

export interface DbSlimmingBackupDirectorySelection {
  selected: boolean;
  grantId?: string;
  displayPath?: string;
}

export interface DbSlimmingScheduleInput {
  scanId: string;
  backupEnabled: boolean;
  backupDirectoryGrantId?: string;
}

export type DbSlimmingScheduleResult = { scheduled: true } | { scheduled: false };

export type DbSlimmingStartupPhase =
  | 'preparing'
  | 'backing-up'
  | 'copying'
  | 'cleaning'
  | 'compacting'
  | 'verifying'
  | 'finalizing'
  | 'cancelling';

export interface DbSlimmingMaintenanceProgress {
  phase: Exclude<DbSlimmingStartupPhase, 'cancelling'>;
  progress: number;
  cancellable: boolean;
}

export interface DbSlimmingStartupProgress
  extends Omit<DbSlimmingMaintenanceProgress, 'phase'> {
  requestId: string;
  phase: DbSlimmingStartupPhase;
  startedAt: number;
  updatedAt: number;
  estimatedTotalMs: number;
}

export interface DbSlimmingStartupCancelResult {
  cancelled: boolean;
}

export type DbSlimmingFailureReason =
  | 'backup-failed'
  | 'cleanup-failed'
  | 'database-in-use'
  | 'insufficient-space'
  | 'integrity-check-failed'
  | 'replacement-failed'
  | 'recovery-failed';

export type DbSlimmingResult =
  | {
      id: string;
      status: 'completed';
      finishedAt: number;
      archiveAgeMonths: DbSlimmingArchiveAge;
      activeTaskCount?: number;
      deletedTaskCount: number;
      archivedTaskCount: number;
      messageCount: number;
      beforeBytes: number;
      afterBytes: number;
      reclaimedBytes: number;
      backupCreated: boolean;
      backupLocation?: DbSlimmingBackupLocation;
    }
  | {
      id: string;
      status: 'failed';
      finishedAt: number;
      archiveAgeMonths: DbSlimmingArchiveAge;
      reason: DbSlimmingFailureReason;
      originalDatabaseRestored: boolean;
    };
