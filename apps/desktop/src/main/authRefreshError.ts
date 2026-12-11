import { AuthApiError } from '@cindy/auth-client';

export function isDefinitiveRefreshError(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    [
      'INVALID_REFRESH_TOKEN',
      'REFRESH_TOKEN_EXPIRED',
      'DEVICE_MISMATCH',
      'ACCOUNT_UNAVAILABLE',
      'MEMBERSHIP_DISABLED',
    ].includes(error.code)
  );
}

