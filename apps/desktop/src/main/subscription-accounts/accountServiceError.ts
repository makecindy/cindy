export class AccountServiceUnreachableError extends Error {
  override name = 'AccountServiceUnreachableError';
}

export function isAccountServiceUnreachable(error: unknown): error is AccountServiceUnreachableError {
  return error instanceof AccountServiceUnreachableError;
}

export class CodexAccountReadDeferred extends Error {
  constructor(readonly retryAt: number) {
    super('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] The Codex account service is temporarily unreachable');
  }
}
