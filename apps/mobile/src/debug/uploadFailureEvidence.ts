export type UploadFailurePhase =
  | 'token'
  | 'source'
  | 'preprocess'
  | 'upload'
  | 'connection'
  | 'snapshot'
  | 'digest'
  | 'peer'
  | 'encrypted'
  | 'presign'
  | 'oss'
  | 'retain';

export interface UploadFailurePoint {
  phase: UploadFailurePhase;
  reason?: 'SOURCE_SIZE_CHANGED' | 'OSS_SIZE_LIMIT';
}

const FIXED_REASONS: ReadonlySet<string> = new Set([
  'ERR_PHOTO_LOAD',
  'ERR_PHOTO_LOAD_BUSY',
  'ERR_PHOTO_SELECTION_RELEASED',
  'ERR_FILE_NOT_EXISTS',
  'ERR_FILE_NOT_READABLE',
  'ERR_FILE_NOT_WRITABLE',
  'ATTACHMENT_IS_DIRECTORY',
  'OUTBOX_FILE_INVALID',
  'OUTBOX_STORAGE_UNAVAILABLE',
  'UPLOAD_FILE_MISSING',
  'UPLOAD_CANCELLED',
  'NATIVE_BACKGROUND_UPLOAD_UNAVAILABLE',
  'REQUEST_TIMEOUT',
  'UPLOAD_RETRYABLE_HTTP',
  'TIMEOUT',
  'FILE_PEER_ANSWER',
  'FILE_PEER_BLOCK',
  'FILE_PEER_CHANGED',
  'FILE_PEER_CLOSED',
  'FILE_PEER_OPEN',
  'FILE_PEER_REPLY',
  'FILE_PEER_RESET',
  'FILE_PEER_SIZE',
  'FILE_PEER_SLOW',
  'FILE_PEER_TIMEOUT',
  'FILE_PEER_UNAVAILABLE',
  'FILE_PEER_UPLOAD',
  'INVALID_MEDIA_CHUNK',
  'INVALID_MEDIA_HASH',
  'INVALID_MEDIA_SESSION',
  'INVALID_RESPONSE',
  'RELAY_CREDENTIAL_UNAVAILABLE',
  'MEDIA_CANCELLED',
  'MEDIA_OFFSET_MISMATCH',
  'MEDIA_SESSION_LIMIT',
  'MEDIA_SIZE_MISMATCH',
  'MEDIA_SOURCE_CHANGED',
  'MEDIA_STORAGE_REJECTED',
  'MEDIA_STREAM_UNSUPPORTED',
  'MEDIA_UPLOAD_BUSY',
  'NATIVE_ENGINE_FAILURE',
  'AGENT_NET_COMMAND_FAILED',
  'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED',
  'AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED',
  'AGENT_NET_ENGINE_CLOSED',
  'AGENT_NET_IDENTITY_CHANGED',
  'AGENT_NET_IDENTITY_REFUSED',
  'AGENT_NET_IDENTITY_REQUIRED',
  'AGENT_NET_MEDIA_PEER_UNAVAILABLE',
  'AGENT_NET_MEDIA_SCOPE_MISMATCH',
  'AGENT_NET_NATIVE_BINARY_REQUIRED',
  'AGENT_NET_NATIVE_COMMAND_FAILED',
  'AGENT_NET_NATIVE_IDENTITY_MISMATCH',
  'AGENT_NET_NATIVE_UPDATE_REQUIRED',
  'AGENT_NET_NETWORK_ERROR',
  'AGENT_NET_OWNER_CHANGED',
  'AGENT_NET_PREFERENCES_UNREADABLE',
  'AGENT_NET_REQUEST_TIMEOUT',
  'NSURLError:-1',
  'NSURLError:-995',
  'NSURLError:-996',
  'NSURLError:-997',
  'NSURLError:-999',
  'NSURLError:-1001',
  'NSURLError:-1003',
  'NSURLError:-1004',
  'NSURLError:-1005',
  'NSURLError:-1009',
  'NSURLError:-1017',
  'NSURLError:-1020',
  'NSURLError:-1200',
]);

const GENERIC_REASONS: ReadonlySet<string> = new Set([
  'ERR_UNEXPECTED',
  'ERR_FILE_SYSTEM_COPY_FAILED',
  'E_FILE_NOT_COPIED',
  'OUTBOX_FILE_COPY_FAILED',
  'UPLOAD_START_FAILED',
  'UPLOAD_ERROR',
  'IO_ERROR',
  'NETWORK_UNAVAILABLE',
]);

const SYSTEM_CODES: Readonly<Record<string, string>> = {
  ENOSPC: 'ENOSPC',
  EDQUOT: 'ENOSPC',
  EACCES: 'EACCES',
  EPERM: 'EACCES',
  ENOENT: 'ENOENT',
  ECONNRESET: 'ECONNRESET',
  ECONNABORTED: 'ECONNABORTED',
  ECONNREFUSED: 'ECONNREFUSED',
  EPIPE: 'EPIPE',
  ENETUNREACH: 'ENETUNREACH',
  EHOSTUNREACH: 'ENETUNREACH',
};

const SYSTEM_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bENOSPC\b|\bEDQUOT\b|no space left/i, 'ENOSPC'],
  [/\bEACCES\b|\bEPERM\b|permission den(?:ial|ied)|isn't readable/i, 'EACCES'],
  [/\bENOENT\b|no such file|FileNotFoundException|(?:source '[^']*'|parameter 'srcFile') does not exist/i, 'ENOENT'],
  [/\bECONNRESET\b|connection reset/i, 'ECONNRESET'],
  [/\bECONNABORTED\b|connection abort/i, 'ECONNABORTED'],
  [/\bECONNREFUSED\b|connection refused/i, 'ECONNREFUSED'],
  [/\bEPIPE\b|broken pipe/i, 'EPIPE'],
  [/\bENETUNREACH\b|\bEHOSTUNREACH\b/i, 'ENETUNREACH'],
  [/\bEAI_[A-Z]+\b|unable to resolve host/i, 'DNS_UNRESOLVED'],
];

const LOCATION_TEXT = /(?:[a-z][a-z0-9+.-]*:\/)?\/(?:[^\n:]*?\.[a-z0-9]{1,5}\b[^\s'"()]*|[^\s'"()]+)/gi;
const MAX_CAUSE_DEPTH = 4;
const MAX_TEXT_CHARS = 2_000;

function firstListed(list: ReadonlySet<string>, ...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && list.has(value));
}

function classifyReason(error: unknown): string {
  let specific: string | undefined;
  let generic: string | undefined;
  let hasCode = false;
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth += 1) {
    if (typeof current !== 'object') {
      specific = firstListed(FIXED_REASONS, current) ?? specific;
      generic = firstListed(GENERIC_REASONS, current) ?? generic;
      break;
    }
    const { code, retryableReason, message, name, cause } = current as Record<string, unknown>;
    hasCode ||= typeof code === 'string' && code.length > 0;
    const text = typeof message === 'string' ? message.slice(0, MAX_TEXT_CHARS).replace(LOCATION_TEXT, ' ') : '';
    specific = firstListed(FIXED_REASONS, code, message)
      ?? (typeof code === 'string' && Object.hasOwn(SYSTEM_CODES, code) ? SYSTEM_CODES[code] : undefined)
      ?? SYSTEM_TEXT.find(([pattern]) => pattern.test(text))?.[1]
      ?? firstListed(FIXED_REASONS, retryableReason)
      ?? (name === 'TypeError' || name === 'RangeError' || name === 'ReferenceError' ? 'JS_ERROR' : undefined)
      ?? specific;
    generic = firstListed(GENERIC_REASONS, code, message, retryableReason) ?? generic;
    current = cause;
  }
  return specific ?? generic ?? (hasCode ? 'UNLISTED_CODE' : 'UNCODED');
}

export function uploadFailureReason(error: unknown): string {
  try {
    return classifyReason(error);
  } catch {
    return 'UNCODED';
  }
}
