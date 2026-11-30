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

function isForkTransportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const field = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const code = typeof field === 'string' && field !== 'UNKNOWN' ? field : /\[([A-Z_]+)\]/.exec(message)?.[1];
  // Untyped IPC failures have no trustworthy execution outcome. Do not infer
  // rejection from their wording; a single status read is the commit witness.
  if (!code || code === 'UNKNOWN') return true;
  return ['INVOKE_TIMEOUT', 'TIMEOUT', 'REQUEST_TIMEOUT', 'NOT_CONNECTED', 'LINK_NOT_OPEN',
    'PEER_RESET', 'BACKPRESSURE', 'DEVICE_OFFLINE', 'DEVICE_UNRESPONSIVE',
    'NETWORK_UNAVAILABLE', 'NETWORK_ERROR', 'REMOTE_RESULT_UNKNOWN', 'REMOTE_TIMEOUT']
    .includes(code.replace(/^DEVICE_LINK_/, ''));
}

/** One create and at most one read; both clients use the same error boundary. */
export async function recoverForkRequest<T>(
  request: ForkRequest,
  invoke: (value: ForkRequest) => Promise<ForkReceipt<T>>,
): Promise<ForkClientReceipt<T>> {
  try { return await invoke(request); }
  catch (failure) {
    if (request.action === 'status') throw failure;
    // The host returns unknown after an irreversible write. Its explicit
    // business refusal is a failed create, not an invitation to poll status.
    if (!isForkTransportFailure(failure)) return { state: 'failed', failure };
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
