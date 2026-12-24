export const INCOMING_SHARE_BUSY = 'INCOMING_SHARE_BUSY';
export const INCOMING_SHARE_DATA_LOST = 'INCOMING_SHARE_DATA_LOST';
export const INCOMING_SHARE_SYSTEM_CANCELLED = 'INCOMING_SHARE_SYSTEM_CANCELLED';
export const INCOMING_SHARE_ACK_FAILED = 'INCOMING_SHARE_ACK_FAILED';

export type IncomingShareFailure = 'busy' | 'dataLost' | 'systemCancelled' | 'unknown';

function failureFromCode(code: string | undefined): IncomingShareFailure | undefined {
  switch (code) {
    case 'EWOULDBLOCK':
    case 'EAGAIN':
    case INCOMING_SHARE_BUSY:
      return 'busy';
    case 'ENOENT':
    case 'EINVAL':
    case INCOMING_SHARE_DATA_LOST:
      return 'dataLost';
    case 'ECANCELED':
    case INCOMING_SHARE_SYSTEM_CANCELLED:
      return 'systemCancelled';
    default:
      return undefined;
  }
}

function codeForFailure(failure: IncomingShareFailure | undefined): string {
  switch (failure) {
    case 'busy': return INCOMING_SHARE_BUSY;
    case 'dataLost': return INCOMING_SHARE_DATA_LOST;
    case 'systemCancelled': return INCOMING_SHARE_SYSTEM_CANCELLED;
    default: return INCOMING_SHARE_ACK_FAILED;
  }
}

function readStringField(error: unknown, field: 'code' | 'message'): string | undefined {
  if (!error || typeof error !== 'object' || !(field in error)) return undefined;
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

export function incomingShareFailureCode(error: unknown): string {
  return codeForFailure(
    failureFromCode(readStringField(error, 'code')) ?? failureFromCode(readStringField(error, 'message')),
  );
}

export function incomingShareFailureMessageKey(error: unknown): string {
  const failure = failureFromCode(readStringField(error, 'message'))
    ?? failureFromCode(error instanceof Error ? error.message : undefined)
    ?? failureFromCode(readStringField(error, 'code'));
  switch (failure) {
    case 'busy': return 'composer.upload.shareReceiveBusy';
    case 'dataLost': return 'composer.upload.shareReceiveDataLost';
    case 'systemCancelled': return 'composer.upload.shareReceiveSystemCancelled';
    default: return 'composer.upload.shareReceiveFailed';
  }
}
