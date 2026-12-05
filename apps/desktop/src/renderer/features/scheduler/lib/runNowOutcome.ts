/**
 * Classify a failed `maker:schedule:run-now` call that may have been accepted.
 *
 * Writes are never replayed, and the Host keeps executing a run whose caller
 * disconnected. Only the Host can know the request arrived without answering, so
 * it reports RESULT_UNKNOWN (never a transport code) for that case. The run
 * record is the source of truth, and the window must not present it as a failure.
 */
import { extractIpcError } from '../../../../shared/ipcError';

export function isUnknownRunNowOutcome(error: unknown): boolean {
  return extractIpcError(error)?.code === 'RESULT_UNKNOWN';
}
