import { readCreateSessionOpts, type ReadCreateSessionOptsDeps } from '../../desktop/src/main/maker-ipc/sessionRequest.js';
import { createBusinessSessionId } from '../../desktop/src/main/sessionIds.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

function hasRemoteWorkerMarker(value: unknown): boolean {
  return !!value && typeof value === 'object' && ('orcaRemoteLead' in value || 'orcaRemoteWorker' in value);
}

/** Remote controllers may omit the id of a dialogue task (no project, no
 * preset id), so Host mints one exactly as the desktop create handler does. */
export function readHostCreateSessionOpts(
  input: unknown,
  allocateDialogueWorkspace: NonNullable<ReadCreateSessionOptsDeps['allocateDialogueWorkspace']>,
) {
  if (hasRemoteWorkerMarker(input) || hasRemoteWorkerMarker((input as { vendorOptions?: unknown } | null)?.vendorOptions))
    throwIpcError('INVALID_PARAMS', 'Use the collaboration Worker creation channel');
  return readCreateSessionOpts(input, { allocateDialogueWorkspace, createSessionId: createBusinessSessionId });
}
