import { readCreateSessionOpts, type ReadCreateSessionOptsDeps } from '../../desktop/src/main/maker-ipc/sessionRequest.js';
import { createBusinessSessionId } from '../../desktop/src/main/sessionIds.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

function hasRemoteWorkerMarker(value: unknown): boolean {
  return !!value && typeof value === 'object' && ('orcaRemoteLead' in value || 'orcaRemoteWorker' in value);
}

export function assertPublicSessionOptions(input: unknown): void {
  if (input && typeof input === 'object' && (('reviewMode' in input && input.reviewMode) || ('reviewReadPaths' in input && input.reviewReadPaths != null) ||
      ('source' in input && input.source === 'review')))
    throwIpcError('INVALID_PARAMS', 'Review tasks require the private review service');
}

export function readHostCreateSessionOpts(
  input: unknown,
  allocateDialogueWorkspace: NonNullable<ReadCreateSessionOptsDeps['allocateDialogueWorkspace']>,
) {
  assertPublicSessionOptions(input);
  if (hasRemoteWorkerMarker(input) || hasRemoteWorkerMarker((input as { vendorOptions?: unknown } | null)?.vendorOptions))
    throwIpcError('INVALID_PARAMS', 'Use the collaboration Worker creation channel');
  return readCreateSessionOpts(input, { allocateDialogueWorkspace, createSessionId: createBusinessSessionId });
}
