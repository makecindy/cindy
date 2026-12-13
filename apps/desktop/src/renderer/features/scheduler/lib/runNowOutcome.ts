import { extractIpcError } from '../../../../shared/ipcError';

const UNKNOWN_RUN_NOW_ERROR_CODES = new Set([
  'RESULT_UNKNOWN',
  'REMOTE_RESULT_UNKNOWN',
  'DEVICE_LINK_TIMEOUT',
]);

export function isUnknownRunNowOutcome(error: unknown): boolean {
  const code = extractIpcError(error)?.code;
  return code !== undefined && UNKNOWN_RUN_NOW_ERROR_CODES.has(code);
}
