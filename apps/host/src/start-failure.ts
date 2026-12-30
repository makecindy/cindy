import { AuthApiError } from '@cindy/auth-client';
import { isDefinitiveRefreshError } from '../../desktop/src/main/authRefreshError.js';
import { isUndecryptableCredentialError } from '../../desktop/src/main/authSafeStorageHealth.js';
import { OwnerDatabaseError } from '../../desktop/src/main/localDb/startupCore.js';
import type { HostStartFailureReason, HostUnavailable } from '../../desktop/src/shared/hostStartFailure.js';
import { HostProfileInUseError } from './agent/profile-coexistence.js';
import { HostRefreshDeferredError, HostSessionMissingError } from './auth/refresh.mjs';
import { HostCrossRegionPersonalAccountError } from './auth/region-policy.js';
import { HostUnreadableSignInError } from './auth/unreadable-login-recovery.js';

export class HostAccountMismatchError extends Error {
  constructor() {
    super('The signed-in account does not match the active Host profile');
    this.name = 'HostAccountMismatchError';
  }
}

export class HostSignInRequiredError extends Error {
  constructor() {
    super('Sign in with `cindy-host login` before opening account data');
    this.name = 'HostSignInRequiredError';
  }
}

function isSignInServiceUnreachable(error: unknown): boolean {
  if (error instanceof HostRefreshDeferredError) return error.networkFailure;
  return error instanceof AuthApiError && error.statusCode === 0
    && (error.code === 'NETWORK_ERROR' || error.code === 'REQUEST_TIMEOUT');
}

export function classifyHostStartFailure(error: unknown): HostStartFailureReason | null {
  if (error instanceof HostSignInRequiredError || error instanceof HostSessionMissingError
    || error instanceof HostCrossRegionPersonalAccountError || isDefinitiveRefreshError(error)) return null;
  if (isUndecryptableCredentialError(error)) return 'HOST_SIGN_IN_UNREADABLE';
  if (error instanceof HostProfileInUseError) return 'HOST_PROFILE_IN_USE_BY_DESKTOP';
  if (error instanceof HostAccountMismatchError) return 'HOST_ACCOUNT_MISMATCH';
  if (error instanceof OwnerDatabaseError) {
    return error.code === 'DB_SCHEMA_LOCKED' ? 'HOST_DATABASE_LOCKED' : 'HOST_DATABASE_UNAVAILABLE';
  }
  if (isSignInServiceUnreachable(error)) return 'HOST_SIGN_IN_SERVICE_UNREACHABLE';
  return 'HOST_START_FAILED';
}

export function classifyHostStartFailureDetail(error: unknown): HostUnavailable | null {
  const reason = classifyHostStartFailure(error);
  if (!reason) return null;
  if (reason === 'HOST_SIGN_IN_UNREADABLE' && error instanceof HostUnreadableSignInError && error.hasMultipleAccounts) {
    return { reason, hasMultipleAccounts: true };
  }
  return { reason };
}
