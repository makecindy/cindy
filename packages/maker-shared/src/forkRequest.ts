export interface ForkTarget {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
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
  target?: ForkTarget;
  forkTeamContext?: true;
  allowPluginHandoff?: true;
}

export function teamForkFailure(error: unknown): string | undefined {
  return /\[TEAM_FORK_UNAVAILABLE\] ([A-Z_]+)/.exec(String(error))?.[1];
}

export type ForkOutcome = 'native' | 'history-handoff';
export interface ForkReceipt<T> {
  state: 'not-sent' | 'pending' | 'unknown' | 'failed' | 'complete';
  session?: T;
  outcome?: ForkOutcome;
}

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
  if (!code || code === 'UNKNOWN') return true;
  return FORK_TRANSPORT_ERROR_CODES.has(code.replace(/^DEVICE_LINK_/, ''));
}

export function shouldForgetForkRequest(action: ForkRequest['action'], error: unknown): boolean {
  const code = extractForkErrorCode(error);
  if (!code) return false;
  if (action === 'status') return code === 'NOT_FOUND';
  return DEFINITE_FORK_CREATE_FAILURE_CODES.has(code) || code.startsWith('REMOTE_AGENT_');
}

export async function recoverForkRequest<T>(
  request: ForkRequest,
  invoke: (value: ForkRequest) => Promise<ForkReceipt<T>>,
): Promise<ForkClientReceipt<T>> {
  try { return await invoke(request); }
  catch (failure) {
    if (request.action === 'status') throw failure;
    if (!isForkTransportFailure(failure)) throw failure;
    let receipt: ForkReceipt<T>;
    try { receipt = await invoke({ ...request, action: 'status' }); }
    catch (lookupFailure) {
      if (!isForkTransportFailure(lookupFailure)) throw lookupFailure;
      return { state: 'unknown' };
    }
    return receipt.state === 'failed' || receipt.state === 'not-sent'
      ? { ...receipt, failure } : receipt;
  }
}

export function createForkRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function forkChoiceKey(choice: Pick<ForkRequest, 'forkTeamContext' | 'allowPluginHandoff'>): string {
  if (!choice.forkTeamContext) return 'ordinary';
  return choice.allowPluginHandoff ? 'team-handoff' : 'team';
}
