import { extractIpcError } from '../../../../shared/ipcError';

export function isUnknownRunNowOutcome(error: unknown): boolean {
  return extractIpcError(error)?.code === 'RESULT_UNKNOWN';
}
