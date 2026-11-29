import { DeviceLinkError, type InvokeResultPayload } from './protocol.js';

export const SESSION_DELETE_STATUS_CHANNEL = 'local-db:sessions:delete-status:v1';
export const REMOTE_SESSION_DELETION_UNKNOWN = 'REMOTE_RESULT_UNKNOWN';

export type SessionDeletionStatus = { id: string; status: 'deleted' };

// The desktop and Host share these delete-target guards. Their IPC replies
// expose the reason as text, including on peers predating the status channel.
const DELETE_TARGET_PRE_WRITE_REJECTIONS = new Set([
  'This follow-up is now an independent task. Reopen it from the task list to delete it.',
  'Finish closing the follow-up before deleting it.',
  'Follow-up collaboration is being linked. Try again after it appears.',
  'The session is no longer a follow-up',
  'The follow-up is still attached to its parent task',
]);

export function parseSessionDeletionStatusRequest(args: unknown): string | undefined {
  if (!Array.isArray(args) || args.length !== 1) return;
  const [id] = args;
  if (typeof id === 'string' && id.trim() && id.length <= 512) return id;
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  return /^\[([A-Z_]+)\]/.exec(error.message)?.[1];
}

export function isRemoteSessionDeletionUnknown(error: unknown): boolean {
  return errorCode(error) === REMOTE_SESSION_DELETION_UNKNOWN;
}

export function remoteSessionDeleteTarget(channel: string, args: readonly unknown[]): string | undefined {
  if (channel !== 'local-db:sessions:patch-meta' || typeof args[0] !== 'string') return;
  const patch = args[1];
  if (patch && typeof patch === 'object' && 'status' in patch && patch.status === 'deleted') return args[0];
}

function isDeletionStatus(value: unknown, id: string): value is SessionDeletionStatus {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && 'id' in value && value.id === id && 'status' in value && value.status === 'deleted');
}

/** Exact follow-up refusals shared by the desktop and Host delete transaction. */
export function remoteSessionDeleteTargetRefusal(error: unknown): string | undefined {
  if (!(error instanceof Error) || (error instanceof DeviceLinkError && error.inFlight === true)) return;
  const reason = error.message.replace(/^\[PRECONDITION_FAILED\] /, '');
  return DELETE_TARGET_PRE_WRITE_REJECTIONS.has(reason) ? reason : undefined;
}

function refusedBeforeWrite(error: unknown): boolean {
  if (error instanceof DeviceLinkError && error.inFlight === true) return false;
  switch (errorCode(error)) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
    case 'INVALID_PARAMS':
    case 'DEVICE_OFFLINE':
    case 'DEVICE_UNRESPONSIVE':
    case 'DEVICE_LINK_CONTROL_DISABLED':
    case 'NOT_CONNECTED':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'LINK_NOT_OPEN':
      return true;
    case 'BACKPRESSURE':
      return error instanceof DeviceLinkError && error.inFlight === false;
    default:
      // An unqualified NOT_FOUND, PRECONDITION_FAILED or access rejection
      // can also replace a completed write's result at the delivery boundary.
      return error instanceof Error && (
        remoteSessionDeleteTargetRefusal(error) !== undefined ||
        error.message === '[NOT_FOUND] Session 不存在' ||
        /^\[PRECONDITION_FAILED\] HOST_PROFILE_IN_USE_BY_DESKTOP(?:_AT_START)?(?::|$)/.test(error.message) ||
        error.message === '[PRECONDITION_FAILED] Bot task lifecycle is managed by teammate recovery and history controls'
      );
  }
}

/** Adapt a raw Device Link invocation without losing its pre-write error code. */
export function unwrapSessionDeletionInvoke(response: InvokeResultPayload): unknown {
  if (response.ok) return response.result;
  if (response.error.code === 'IPC_ERROR') throw new Error(response.error.message);
  throw new DeviceLinkError(response.error.code, response.error.message);
}

/**
 * One write. Only its exact receipt or one explicitly scoped tombstone read
 * can confirm deletion. Existing GET/list results do not prove a tombstone.
 */
export async function confirmRemoteSessionDeletion<T>(
  sessionId: string,
  { write, readStatus, assertCurrent }: {
    write(): Promise<T>;
    readStatus(): Promise<unknown>;
    assertCurrent(): void;
  },
): Promise<T | SessionDeletionStatus> {
  assertCurrent();
  let receipt: T | undefined;
  try { receipt = await write(); }
  catch (error) {
    if (refusedBeforeWrite(error)) throw error;
    // A revocation can replace a successful write's reply. The outcome is
    // unknown, and the caller must not send a follow-up under that grant.
    if (['ACCESS_REVOKED', 'REMOTE_DISABLED', 'PERMISSION_DENIED'].includes(errorCode(error) ?? '')) {
      throw unconfirmedDeletion();
    }
  }
  try {
    assertCurrent();
    if (isDeletionStatus(receipt, sessionId)) return receipt;
    const status = await readStatus();
    assertCurrent();
    if (isDeletionStatus(status, sessionId)) return { id: sessionId, status: 'deleted' };
  } catch {
    // Older peers do not declare the status channel. An unavailable or stale
    // read cannot turn a possible commit into either success or an invitation to retry.
  }
  throw unconfirmedDeletion();
}

function unconfirmedDeletion(): Error {
  return new Error(`[${REMOTE_SESSION_DELETION_UNKNOWN}] Task deletion could not be confirmed`);
}
