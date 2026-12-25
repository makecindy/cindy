export type RelayErrorCode =
  | 'BAD_REQUEST'
  | 'RELAY_CREDENTIAL_INVALID'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'NOT_SUPPORTED'
  | 'ACCOUNT_MISMATCH'
  | 'QUOTA_EXCEEDED'
  | 'ALREADY_INITIALIZED'
  | 'NOT_INITIALIZED'
  | 'STATE_INVALID'
  | 'INTERNAL';

const HTTP_STATUS: Record<RelayErrorCode, number> = {
  BAD_REQUEST: 400,
  RELAY_CREDENTIAL_INVALID: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  NOT_SUPPORTED: 501,
  ACCOUNT_MISMATCH: 403,
  QUOTA_EXCEEDED: 507,
  ALREADY_INITIALIZED: 409,
  NOT_INITIALIZED: 500,
  STATE_INVALID: 500,
  INTERNAL: 500,
};

export class RelayError extends Error {
  constructor(
    readonly code: RelayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RelayError';
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }
}
