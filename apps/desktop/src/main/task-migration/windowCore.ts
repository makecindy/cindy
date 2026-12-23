import { DeviceLinkError, isRawNetworkTransferError, parseTaskMigrationRequest } from '@cindy/device-link';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createTaskMigrationService } from './serviceCore.js';

export const migrationErrorCode = (error: unknown): string => {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') return 'MIGRATION_NO_SPACE';
  if (error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE') return 'DEVICE_OFFLINE';
  const message = error instanceof Error ? error.message : '';
  if (/\bDEVICE_LINK_DEVICE_OFFLINE\b/.test(message)) return 'DEVICE_LINK_DEVICE_OFFLINE';
  const code = /\bMIGRATION_[A-Z_]+\b/.exec(message)?.[0];
  if (code) return code;
  return isRawNetworkTransferError(error) ? 'MIGRATION_TRANSFER_FAILED' : 'MIGRATION_FAILED';
};

export function createTaskMigrationWindowHandler(
  admit: (event: Electron.IpcMainInvokeEvent) => void,
  migration: Pick<ReturnType<typeof createTaskMigrationService>, 'route'>,
) {
  return async (event: Electron.IpcMainInvokeEvent, device: unknown, raw: unknown) => {
    admit(event);
    const request = parseTaskMigrationRequest(raw);
    const frame = event.senderFrame;
    const check = () => {
      admit(event);
      if (frame !== event.senderFrame) throw new Error('MIGRATION_ACCESS_REVOKED');
    };
    try {
      return await migration.route(request, device, check);
    } catch (error) {
      if ((error as { code?: string })?.code === 'PERMISSION_DENIED') throw error;
      throwIpcError('PRECONDITION_FAILED', migrationErrorCode(error));
    }
  };
}
