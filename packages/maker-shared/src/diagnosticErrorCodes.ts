export const SYNC_DIAGNOSTIC_CODES = [
  'SYNC_UNAUTHORIZED',
  'SYNC_BACKPRESSURE',
  'SYNC_PROTOCOL_ERROR',
  'SYNC_REMOTE_DISABLED',
  'SYNC_LINK_CLOSED',
  'SYNC_TIMEOUT',
  'SYNC_PEER_RESET',
  'SYNC_OFFLINE',
  'SYNC_NOT_CONNECTED',
  'SYNC_CHANNEL_NOT_ALLOWED',
  'SYNC_RATE_LIMITED',
  'SYNC_NETWORK_ERROR',
  'SYNC_CRYPTO_ERROR',
  'SYNC_FAILED',
  'SYNC_UNKNOWN',
] as const;

export type SyncDiagnosticCode = typeof SYNC_DIAGNOSTIC_CODES[number];

export const MEDIA_UPLOAD_DIAGNOSTIC_CODES = [
  'UPLOAD_MEDIA_QUOTA',
  'UPLOAD_PEER_UNAVAILABLE',
  'UPLOAD_TOO_LARGE',
  'UPLOAD_STORAGE_REJECTED',
  'UPLOAD_UNAUTHORIZED',
  'UPLOAD_RATE_LIMITED',
  'UPLOAD_TIMEOUT',
  'UPLOAD_NETWORK_ERROR',
  'UPLOAD_FAILED',
] as const;

export type MediaUploadDiagnosticCode = typeof MEDIA_UPLOAD_DIAGNOSTIC_CODES[number];

export const TURN_DIAGNOSTIC_CODES = [
  'TURN_EMPTY_SERVERS',
  'TURN_TIMEOUT',
  'TURN_HTTP_ERROR',
  'TURN_INVALID_RESPONSE',
  'TURN_NETWORK_ERROR',
  'TURN_FAILED',
] as const;

export type TurnDiagnosticCode = typeof TURN_DIAGNOSTIC_CODES[number];

const MAX_CLASSIFIED_TEXT_CHARS = 2_000;

const SYNC_WRAPPER_CODES: ReadonlyMap<string, SyncDiagnosticCode> = new Map([
  ['DEVICE_OFFLINE', 'SYNC_OFFLINE'],
  ['PEER_RESET', 'SYNC_PEER_RESET'],
  ['LINK_NOT_OPEN', 'SYNC_NOT_CONNECTED'],
  ['NOT_CONNECTED', 'SYNC_NOT_CONNECTED'],
  ['IPC_ERROR', 'SYNC_FAILED'],
]);

const SYNC_DIRECT_CODES: ReadonlyMap<string, SyncDiagnosticCode> = new Map([
  ['ACCESS_REVOKED', 'SYNC_UNAUTHORIZED'],
  ['UNAUTHORIZED', 'SYNC_UNAUTHORIZED'],
  ['FORBIDDEN', 'SYNC_UNAUTHORIZED'],
  ['AUTH_EXPIRED', 'SYNC_UNAUTHORIZED'],
  ['TOKEN_EXPIRED', 'SYNC_UNAUTHORIZED'],
  ['INVALID_TOKEN', 'SYNC_UNAUTHORIZED'],
  ['HTTP_401', 'SYNC_UNAUTHORIZED'],
  ['HTTP_403', 'SYNC_UNAUTHORIZED'],
  ['BACKPRESSURE', 'SYNC_BACKPRESSURE'],
  ['AGENT_NET_SESSION_BACKLOG', 'SYNC_BACKPRESSURE'],
  ['FRAME_TOO_LARGE', 'SYNC_PROTOCOL_ERROR'],
  ['FRAME_INVALID', 'SYNC_PROTOCOL_ERROR'],
  ['PAYLOAD_TOO_LARGE', 'SYNC_PROTOCOL_ERROR'],
  ['VERSION_MISMATCH', 'SYNC_PROTOCOL_ERROR'],
  ['REMOTE_DISABLED', 'SYNC_REMOTE_DISABLED'],
  ['DEVICE_LINK_REMOTE_DISABLED', 'SYNC_REMOTE_DISABLED'],
  ['INVOKE_TIMEOUT', 'SYNC_TIMEOUT'],
  ['TIMEOUT', 'SYNC_TIMEOUT'],
  ['DIRECT_RUNTIME_TIMEOUT', 'SYNC_TIMEOUT'],
  ['CHANNEL_NOT_ALLOWED', 'SYNC_CHANNEL_NOT_ALLOWED'],
  ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'SYNC_CHANNEL_NOT_ALLOWED'],
  ['RATE_LIMITED', 'SYNC_RATE_LIMITED'],
  ['HTTP_429', 'SYNC_RATE_LIMITED'],
  ['DECRYPT_FAILED', 'SYNC_CRYPTO_ERROR'],
  ['CRYPTO_ERROR', 'SYNC_CRYPTO_ERROR'],
  ['NETWORK_ERROR', 'SYNC_NETWORK_ERROR'],
  ['FAILED', 'SYNC_FAILED'],
]);

const SYNC_INNER_CAUSES: ReadonlyArray<readonly [RegExp, SyncDiagnosticCode]> = [
  [/\b(?:access_revoked|unauthori[sz]ed|forbidden|auth_expired|token_expired|invalid_token)\b|\b(?:http[ _]?|status[ :=]*)?40[13]\b/i, 'SYNC_UNAUTHORIZED'],
  [/\b(?:agent_net_session_backlog|backpressure)\b|expired before socket write/i, 'SYNC_BACKPRESSURE'],
  [/\b(?:frame_too_large|frame_invalid|payload_too_large|version_mismatch)\b/i, 'SYNC_PROTOCOL_ERROR'],
  [/\bremote_disabled\b/i, 'SYNC_REMOTE_DISABLED'],
  [/control link closed|reliable link stalled/i, 'SYNC_LINK_CLOSED'],
];

const SYNC_GENERIC_CAUSES: ReadonlyArray<readonly [RegExp, SyncDiagnosticCode]> = [
  [/\b(?:channel_not_allowed)\b|channel (?:is )?not allowed/i, 'SYNC_CHANNEL_NOT_ALLOWED'],
  [/\b(?:rate_limited|too many requests)\b|\b429\b/i, 'SYNC_RATE_LIMITED'],
  [/\b(?:decrypt\w*|encrypt\w*|crypto\w*|bad mac|signature verification)\b/i, 'SYNC_CRYPTO_ERROR'],
  [/\b(?:invoke_timeout|timeout|timed out|etimedout)\b/i, 'SYNC_TIMEOUT'],
  [/\b(?:econnreset|econnrefused|enotfound|eai_again|enetunreach|ehostunreach|network request failed|failed to fetch|network error|socket hang up)\b/i, 'SYNC_NETWORK_ERROR'],
];

function normalizeCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 64);
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(trimmed)) return undefined;
  return trimmed.toUpperCase();
}

function bracketCode(text: string): string | undefined {
  const match = /^(?:\[IPC_ERROR\]\s*)?\[([A-Za-z][A-Za-z0-9_]*)\]/.exec(text.slice(0, 96));
  return match ? normalizeCode(match[1]) : undefined;
}

function firstMatch(text: string, rules: ReadonlyArray<readonly [RegExp, SyncDiagnosticCode]>): SyncDiagnosticCode | undefined {
  if (!text) return undefined;
  for (const [pattern, code] of rules) {
    if (pattern.test(text)) return code;
  }
  return undefined;
}

export function classifySyncErrorCode(rawError?: string, rawCode?: string): SyncDiagnosticCode {
  try {
    const text = typeof rawError === 'string' ? rawError.slice(0, MAX_CLASSIFIED_TEXT_CHARS) : '';
    const code = normalizeCode(rawCode) ?? bracketCode(text);
    const direct = code ? SYNC_DIRECT_CODES.get(code) : undefined;
    if (direct && direct !== 'SYNC_FAILED') return direct;
    const inner = firstMatch(text, SYNC_INNER_CAUSES);
    if (inner) return inner;
    const wrapper = code ? SYNC_WRAPPER_CODES.get(code) : undefined;
    if (wrapper && wrapper !== 'SYNC_FAILED') return wrapper;
    const generic = firstMatch(text, SYNC_GENERIC_CAUSES);
    if (generic) return generic;
    if (code || text.trim()) return 'SYNC_FAILED';
    return 'SYNC_UNKNOWN';
  } catch {
    return 'SYNC_UNKNOWN';
  }
}

interface ErrorSignals {
  code: string;
  rawCode: string;
  status: number | undefined;
  name: string;
  text: string;
}

function readErrorSignals(error: unknown): ErrorSignals {
  if (typeof error === 'string') {
    return { code: bracketCode(error) ?? '', rawCode: '', status: undefined, name: '', text: error.slice(0, MAX_CLASSIFIED_TEXT_CHARS) };
  }
  if (!error || typeof error !== 'object') return { code: '', rawCode: '', status: undefined, name: '', text: '' };
  const record = error as Record<string, unknown>;
  const causeRecord = record.cause && typeof record.cause === 'object'
    ? record.cause as Record<string, unknown>
    : null;
  const message = typeof record.message === 'string' ? record.message.slice(0, MAX_CLASSIFIED_TEXT_CHARS) : '';
  const causeMessage = typeof causeRecord?.message === 'string'
    ? causeRecord.message.slice(0, MAX_CLASSIFIED_TEXT_CHARS)
    : '';
  const statusCandidate = [
    record.status,
    record.statusCode,
    record.httpStatus,
    causeRecord?.status,
    causeRecord?.statusCode,
    causeRecord?.httpStatus,
  ].find(
    (value): value is number => typeof value === 'number' && Number.isInteger(value),
  );
  const rawCode = typeof record.code === 'string' && record.code.trim()
    ? record.code.trim().slice(0, 64)
    : typeof causeRecord?.code === 'string' && causeRecord.code.trim()
      ? causeRecord.code.trim().slice(0, 64)
      : '';
  const code = normalizeCode(record.code)
    ?? normalizeCode(causeRecord?.code)
    ?? normalizeCode(record.retryableReason)
    ?? bracketCode(message)
    ?? bracketCode(causeMessage)
    ?? '';
  const name = typeof record.name === 'string' && record.name && record.name !== 'Error'
    ? record.name.slice(0, 64)
    : typeof causeRecord?.name === 'string'
      ? causeRecord.name.slice(0, 64)
      : typeof record.name === 'string'
        ? record.name.slice(0, 64)
        : '';
  const text = causeMessage && causeMessage !== message
    ? `${message} ${causeMessage}`.trim().slice(0, MAX_CLASSIFIED_TEXT_CHARS)
    : message || causeMessage;
  return {
    code,
    rawCode,
    status: statusCandidate,
    name,
    text,
  };
}

export function classifyMediaUploadErrorCode(error: unknown): MediaUploadDiagnosticCode {
  try {
    const { code, rawCode, status, name, text } = readErrorSignals(error);
    const haystack = `${code} ${rawCode} ${text}`;
    if (/QUOTA/i.test(code) || /\bquota\b|quota_exceeded|media quota/i.test(text)) return 'UPLOAD_MEDIA_QUOTA';
    if (/PEER_UNAVAILABLE|DEVICE_OFFLINE|PEER_OFFLINE|AGENT_NET_ENCRYPTED_MEDIA(?:_TARGET)?_REQUIRED/.test(code)
      || /peer[_ ]unavailable|device[_ ]offline|agent_net_encrypted_media(?:_target)?_required/i.test(text)) {
      return 'UPLOAD_PEER_UNAVAILABLE';
    }
    if (status === 413 || /TOO_LARGE/.test(code) || /too large|entitytoolarge|payload_too_large/i.test(text)) return 'UPLOAD_TOO_LARGE';
    if (status === 401 || status === 403 || /^(?:UNAUTHORIZED|FORBIDDEN|ACCESS_REVOKED|AUTH_EXPIRED|TOKEN_EXPIRED|INVALID_TOKEN|HTTP_40[13])$/.test(code)
      || /\b(?:unauthori[sz]ed|forbidden|access_revoked|token_expired)\b/i.test(text)) {
      return 'UPLOAD_UNAUTHORIZED';
    }
    if (status === 429 || /RATE_LIMIT/.test(code) || /\b(?:rate[_ ]limited|too many requests)\b/i.test(text)) return 'UPLOAD_RATE_LIMITED';
    if (/TIMEOUT|TIMED_OUT/.test(code) || /^NSURLError:-1001$/i.test(rawCode)
      || name === 'TimeoutError' || /\b(?:timeout|timed out|etimedout|nsurlerror:-1001)\b/i.test(text)) {
      return 'UPLOAD_TIMEOUT';
    }
    if (/STORAGE_REJECTED|INSUFFICIENT_STORAGE/.test(code)
      || /signaturedoesnotmatch|requesttimetooskewed|invalidobjectname|storage rejected|nosuchbucket|accessdenied/i.test(haystack)
      || (status !== undefined && status >= 400 && status < 600)) {
      return 'UPLOAD_STORAGE_REJECTED';
    }
    if (/NETWORK|MEDIA_OFFSET_MISMATCH/.test(code)
      || /^NSURLError:(?:-1003|-1004|-1005|-1009|-1020)$/i.test(rawCode)
      || /\b(?:econnreset|econnrefused|enotfound|eai_again|enetunreach|network request failed|failed to fetch|network error|socket hang up|media_offset_mismatch)\b/i.test(text)) {
      return 'UPLOAD_NETWORK_ERROR';
    }
    return 'UPLOAD_FAILED';
  } catch {
    return 'UPLOAD_FAILED';
  }
}

export interface TurnErrorInput {
  status?: number;
  emptyServers?: boolean;
  timeout?: boolean;
  invalidResponse?: boolean;
  networkError?: boolean;
}

export function classifyTurnErrorCode(input: TurnErrorInput): TurnDiagnosticCode {
  if (input.timeout) return 'TURN_TIMEOUT';
  if (input.networkError) return 'TURN_NETWORK_ERROR';
  if (typeof input.status === 'number' && Number.isFinite(input.status) && (input.status < 200 || input.status >= 300)) {
    return 'TURN_HTTP_ERROR';
  }
  if (input.invalidResponse) return 'TURN_INVALID_RESPONSE';
  if (input.emptyServers) return 'TURN_EMPTY_SERVERS';
  return 'TURN_FAILED';
}
