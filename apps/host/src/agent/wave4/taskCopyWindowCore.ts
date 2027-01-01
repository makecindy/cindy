import { migrationErrorCode } from '../../../../desktop/src/main/task-migration/windowCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { HostIpcOwnerScopeChangedError, parseTypedError } from '../../typed-error.mjs';

function linkFailure(code: unknown) {
  switch (code) {
    case 'NOT_CONNECTED': case 'PEER_RESET': case 'LINK_NOT_OPEN': case 'DEVICE_OFFLINE':
    case 'DEVICE_LINK_DEVICE_OFFLINE': case 'MIGRATION_DISCONNECTED':
      return 'MIGRATION_TARGET_UNREACHABLE';
    case 'CHANNEL_NOT_ALLOWED': return 'MIGRATION_UNSUPPORTED';
    case 'INVOKE_TIMEOUT': return 'MIGRATION_TIMEOUT';
    case 'ENOSPC': return 'MIGRATION_NO_SPACE';
  }
}

export function taskPeerRefusal(error: unknown) {
  const detail = error as { code?: unknown; message?: unknown } | null;
  const message = typeof detail?.message === 'string' &&
    /^(?:Error: )?(?:\[PRECONDITION_FAILED\] )?(MIGRATION_[A-Z_]+)\b/.exec(detail.message)?.[1];
  for (const code of [detail?.code, message]) {
    const mapped = linkFailure(code);
    if (mapped) return mapped;
    switch (code) {
      case 'MIGRATION_NO_SPACE': case 'MIGRATION_HOST_NOT_READY': case 'MIGRATION_TARGET_UNKNOWN':
      case 'MIGRATION_TARGET_NOT_READY': case 'MIGRATION_TARGET_MODEL_UNAVAILABLE': case 'MIGRATION_TIMEOUT':
      case 'MIGRATION_UNSUPPORTED': case 'MIGRATION_TARGET_UNREACHABLE': case 'MIGRATION_RELAY_BLOCKED':
        return code;
    }
  }
  return 'MIGRATION_PEER_REJECTED';
}

export function taskCopyWindowFailure(error: unknown): never {
  if (error instanceof HostIpcOwnerScopeChangedError || parseTypedError(error)) throw error;
  const code = migrationErrorCode(error);
  return throwIpcError('PRECONDITION_FAILED', linkFailure((error as { code?: unknown } | null)?.code) ?? linkFailure(code) ?? code);
}
