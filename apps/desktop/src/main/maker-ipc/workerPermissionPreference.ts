import { DEFAULT_ORCA_WORKER_PERMISSION_MODE } from '../../shared/orca-worker-permission-mode.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function assertWorkerPermissionReset(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { kind?: unknown }).kind !== 'reset')
    throwIpcError('INVALID_PARAMS', 'Invalid Worker permission preference operation');
  if (DEFAULT_ORCA_WORKER_PERMISSION_MODE === 'bypassPermissions' &&
      (raw as { confirmedFullAccess?: unknown }).confirmedFullAccess !== true)
    throwIpcError('PERMISSION_DENIED', 'Full access confirmation required');
}
