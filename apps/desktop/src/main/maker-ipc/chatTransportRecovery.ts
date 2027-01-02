export class ChatOfflineError extends Error {
  constructor(options?: ErrorOptions) { super('CHAT_UNAVAILABLE', options); }
}

const TRANSIENT_RESET_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_HTTP2_PROTOCOL_ERROR',
  'ERR_HTTP2_PING_FAILED',
  'ERR_HTTP2_SERVER_REFUSED_STREAM',
  'ERR_SOCKET_NOT_CONNECTED',
]);

const TRANSIENT_RESET_PATTERN = /\b(ECONNRESET|EPIPE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_HTTP2_PROTOCOL_ERROR|ERR_HTTP2_PING_FAILED|ERR_HTTP2_SERVER_REFUSED_STREAM|ERR_SOCKET_NOT_CONNECTED)\b|socket hang up/i;

export function isTransientGetTransportReset(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 3 && cursor && typeof cursor === 'object'; depth += 1) {
    const candidate = cursor as { code?: unknown; message?: unknown; status?: unknown; cause?: unknown };
    if (typeof candidate.status === 'number') return false;
    if (typeof candidate.code === 'string' && TRANSIENT_RESET_CODES.has(candidate.code)) return true;
    if (typeof candidate.message === 'string') {
      if (candidate.message === 'REQUEST_TIMEOUT' || candidate.message === 'OWNER_CHANGED'
        || candidate.message === 'RESPONSE_TOO_LARGE' || candidate.message === 'CHAT_REDIRECT_REFUSED') {
        return false;
      }
      if (TRANSIENT_RESET_PATTERN.test(candidate.message)) return true;
    }
    cursor = candidate.cause;
  }
  return false;
}

const PROBE_NETWORK_CODES = new Set([
  'REQUEST_TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENETDOWN', 'EHOSTDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_REFUSED', 'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ERR_NAME_NOT_RESOLVED',
  'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
]);

export function isRetryableProbeTransportError(error: unknown): boolean {
  if (isTransientGetTransportReset(error)) return true;
  if (!(error instanceof Error) || 'status' in error) return false;
  const code = 'code' in error ? error.code : error.message;
  return typeof code === 'string' && PROBE_NETWORK_CODES.has(code);
}

const UNREACHABLE_NETWORK_CODES = new Set([
  'ERR_ADDRESS_UNREACHABLE', 'ERR_CONNECTION_FAILED', 'ERR_CONNECTION_ABORTED', 'ERR_NETWORK_IO_SUSPENDED',
]);

export function isUnreachableTransportError(error: unknown): boolean {
  if (isRetryableProbeTransportError(error)) return true;
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && UNREACHABLE_NETWORK_CODES.has(error.code);
}
