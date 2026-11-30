/** Optional v1 request envelope. An object in the first argument fails closed on older hosts. */
export interface ForkTarget {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  /** null explicitly means the computer holding the task and its files. */
  agentDeviceId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

export interface ForkRequest {
  version: 1;
  action: 'create' | 'status';
  requestId: string;
  sourceSessionId: string;
  messageClientId: string;
  /** Present only after an explicit history-handoff choice. Native IDs never cross locations. */
  target?: ForkTarget;
}

export type ForkOutcome = 'native' | 'history-handoff';
export interface ForkReceipt<T> {
  state: 'not-sent' | 'pending' | 'unknown' | 'failed' | 'complete';
  session?: T;
  outcome?: ForkOutcome;
}

/** Client-only diagnostic; never sent in the request/receipt wire envelope. */
export interface ForkClientReceipt<T> extends ForkReceipt<T> {
  failure?: unknown;
}

const FORK_TRANSPORT_ERROR_CODES = new Set([
  'INVOKE_TIMEOUT', 'TIMEOUT', 'REQUEST_TIMEOUT', 'NOT_CONNECTED', 'LINK_CLOSED',
  'LINK_NOT_OPEN', 'PEER_RESET', 'BACKPRESSURE', 'DEVICE_OFFLINE', 'DEVICE_UNRESPONSIVE',
  'NETWORK_UNAVAILABLE', 'NETWORK_ERROR', 'REMOTE_RESULT_UNKNOWN', 'REMOTE_TIMEOUT',
]);

const DEFINITE_FORK_CREATE_FAILURE_CODES = new Set([
  'NOT_FOUND',
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'UNSUPPORTED_CAPABILITY',
  'SOURCE_NEVER_RAN',
  'NO_PRIOR_ASSISTANT',
  'FORK_UNSUPPORTED_HISTORY',
  'CODEX_FORK_STATE_UNAVAILABLE',
]);

export function extractForkErrorCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const field = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof field === 'string' && field !== 'UNKNOWN' && field !== 'IPC_ERROR') {
    return field;
  }
  return /\[([A-Z_]+)\]/.exec(message)?.[1];
}

export function isForkTransportFailure(error: unknown): boolean {
  const code = extractForkErrorCode(error);
  // Untyped IPC/transport failures have no trustworthy execution outcome. Do not
  // infer rejection from their wording; a single status read is the commit witness.
  if (!code || code === 'UNKNOWN') return true;
  return FORK_TRANSPORT_ERROR_CODES.has(code.replace(/^DEVICE_LINK_/, ''));
}

/**
 * True when an error proves this saved request can never resolve to a usable child,
 * so the client should release the saved requestId instead of bricking the anchor.
 * `PERMISSION_DENIED` stays recoverable because an auth/owner change cannot prove
 * an earlier write did not commit.
 */
export function shouldForgetForkRequest(action: ForkRequest['action'], error: unknown): boolean {
  const code = extractForkErrorCode(error);
  if (!code) return false;
  if (action === 'status') return code === 'NOT_FOUND';
  return DEFINITE_FORK_CREATE_FAILURE_CODES.has(code) || code.startsWith('REMOTE_AGENT_');
}

/** One create and at most one read; both clients use the same error boundary. */
export async function recoverForkRequest<T>(
  request: ForkRequest,
  invoke: (value: ForkRequest) => Promise<ForkReceipt<T>>,
): Promise<ForkClientReceipt<T>> {
  try { return await invoke(request); }
  catch (failure) {
    if (request.action === 'status') throw failure;
    // A business refusal is not an invitation to poll. It also cannot prove
    // that an earlier attempt with this ID never wrote (e.g. grant revocation).
    if (!isForkTransportFailure(failure)) throw failure;
    let receipt: ForkReceipt<T>;
    try { receipt = await invoke({ ...request, action: 'status' }); }
    catch (lookupFailure) {
      // A denied lookup says nothing about the earlier write. Keep its ID and
      // show the actual refusal instead of offering an endless pending dialog.
      if (!isForkTransportFailure(lookupFailure)) throw lookupFailure;
      return { state: 'unknown' };
    }
    return receipt.state === 'failed' || receipt.state === 'not-sent'
      ? { ...receipt, failure } : receipt;
  }
}

/** getRandomValues also works on Cindy's custom renderer origin, unlike randomUUID. */
export function createForkRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
