import { extractIpcError } from '../../../../shared/ipcError';

const LINK_HANDSHAKE_TIMEOUT_RE = /\bno link-accept\b/i;

export function isUnknownRunNowOutcome(error: unknown): boolean {
  const ipc = extractIpcError(error);
  if (!ipc) return false;
  if (ipc.code === 'RESULT_UNKNOWN' || ipc.code === 'REMOTE_RESULT_UNKNOWN') return true;
  if (ipc.code === 'DEVICE_LINK_TIMEOUT') return !LINK_HANDSHAKE_TIMEOUT_RE.test(ipc.message);
  return false;
}
