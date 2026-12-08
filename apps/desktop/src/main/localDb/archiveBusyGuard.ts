import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';
import { throwIpcError } from '../utils/ipcValidate.js';

export { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE };

export function assertTaskNotBusyForArchive(
  sessionId: string,
  isBusy?: (sessionId: string) => boolean,
): void {
  if (isBusy?.(sessionId)) {
    throwIpcError('PRECONDITION_FAILED', TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
  }
}
