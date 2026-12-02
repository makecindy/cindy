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

/**
 * True only for transient socket/HTTP2 stream resets that occur before a response
 * completes, making a single retry safe for idempotent GET requests.
 */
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
