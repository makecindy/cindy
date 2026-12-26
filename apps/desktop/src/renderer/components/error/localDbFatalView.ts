export type LocalDbFatalView =
  | 'install-update'
  | 'preparing-update'
  | 'no-update'
  | 'retry-local-db'
  | 'init-failed'
  | 'corrupt'
  | 'runtime-corrupt';

export type UpdateStatusValue = UpdateStatusPayload['status'];

export function resolveLocalDbFatalView(
  status: UpdateStatusValue | undefined,
  code?: string,
  hasPendingRecovery = false,
): LocalDbFatalView {
  if (code === 'DB_RUNTIME_CORRUPT') return 'runtime-corrupt';
  if (code === 'DB_SCHEMA_LOCKED') return 'retry-local-db';
  if (code === 'DB_CORRUPT_NO_BACKUP') return 'corrupt';
  if (code === 'DB_INIT_FAILED') return 'init-failed';
  if (hasPendingRecovery) return 'runtime-corrupt';
  switch (status) {
    case 'ready':
      return 'install-update';
    case 'checking':
    case 'downloading':
    case 'superseding':
      return 'preparing-update';
    default:
      return 'no-update';
  }
}
