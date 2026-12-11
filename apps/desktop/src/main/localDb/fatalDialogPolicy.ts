export type EnsureReadyErrorCode =
  'DB_INIT_FAILED' | 'DB_CORRUPT_NO_BACKUP' | 'MIGRATE_FAILED' | 'DB_SCHEMA_LOCKED';

export function shouldShowNativeFatalDialog(code: EnsureReadyErrorCode): boolean {
  return code !== 'MIGRATE_FAILED' && code !== 'DB_SCHEMA_LOCKED';
}
