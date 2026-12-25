import { isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';

export interface SessionOperationError {
  message: string;
}

export function shouldClearOperationErrorAfterSync(
  current: SessionOperationError | null,
  atSyncStart: SessionOperationError | null,
): boolean {
  return current !== null
    && current === atSyncStart
    && isAutoRecoveringRemoteError(current.message);
}
