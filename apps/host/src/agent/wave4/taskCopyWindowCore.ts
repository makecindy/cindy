import { migrationErrorCode } from '../../../../desktop/src/main/task-migration/windowCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { HostIpcOwnerScopeChangedError, parseTypedError } from '../../typed-error.mjs';

export function taskCopyWindowFailure(error: unknown): never {
  if (error instanceof HostIpcOwnerScopeChangedError || parseTypedError(error)) throw error;
  return throwIpcError('PRECONDITION_FAILED', migrationErrorCode(error));
}
