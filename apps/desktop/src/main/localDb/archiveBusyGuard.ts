import { throwIpcError } from '../utils/ipcValidate.js';

/**
 * Canonical pre-write refusal when a task cannot be archived because a turn,
 * background work, or task creation is still active. Shared by Desktop, Node
 * Host, and the remote MCP error classifier so remote callers receive a
 * definite PRECONDITION_FAILED instead of REMOTE_RESULT_UNKNOWN.
 */
export const TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE =
  'Task is still running or preparing to run and cannot be archived.';

export function assertTaskNotBusyForArchive(
  sessionId: string,
  isBusy?: (sessionId: string) => boolean,
): void {
  if (isBusy?.(sessionId)) {
    throwIpcError('PRECONDITION_FAILED', TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
  }
}
