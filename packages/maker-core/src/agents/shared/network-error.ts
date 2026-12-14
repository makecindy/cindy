export const PI_GATEWAY_DROP_REASON = 'pi-gateway-drop';

export const PI_REQUEST_TIMEOUT_REASON = 'pi-request-timeout';

const GATEWAY_STATUS_PATTERN = /\b50[234]\b/;

export function isTimeoutErrorMessage(message: string, errorStatus?: number): boolean {
  if (errorStatus === 408) return true;
  if (errorStatus === 502 || errorStatus === 503 || errorStatus === 504) return false;
  if (GATEWAY_STATUS_PATTERN.test(message)) return false;
  return /\bETIMEDOUT\b|Gateway Time-?out|Request timed out|The operation timed out|\btimed?\s+out\b/i.test(message);
}

export interface ReconnectAttempt {
  attempt: number;
  maxAttempts: number;
}

export function parseReconnectAttemptMessage(message: string): ReconnectAttempt | null {
  const match = /\bReconnecting(?:\.{3}|…)\s*(\d+)\s*\/\s*(\d+)\b/i.exec(message);
  if (!match) return null;
  const attempt = Number(match[1]);
  const maxAttempts = Number(match[2]);
  if (
    !Number.isSafeInteger(attempt) ||
    !Number.isSafeInteger(maxAttempts) ||
    attempt < 1 ||
    maxAttempts < attempt
  ) {
    return null;
  }
  return { attempt, maxAttempts };
}

export function isNetworkishErrorMessage(message: string): boolean {
  return (
    parseReconnectAttemptMessage(message) !== null ||
    /\b50[234]\b|Bad Gateway|\bService(?:\s+is)?(?:\s+temporarily)?\s+Unavailable\b|\bmodel(?:'s)?\s+availability\s+is\s+(?:currently\s+)?degraded\b|Gateway Time-?out|upstream unreachable|outbound proxy\b[^\n]{0,120}\bunreachable|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_INTERNET_DISCONNECTED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_NAME_NOT_RESOLVED|network is unreachable|fetch failed|network error|socket hang up|AggregateError|Request timed out|^API Error:\s*The operation timed out|^The operation timed out|stream ended before a terminal|Connection error|upstream stream error/i.test(
      message,
    )
  );
}
