import { AsyncLocalStorage } from 'node:async_hooks';

export interface CodexAccountReadRetryIdentity {
  owner: string;
  providerId: string;
  accountId: string;
  nativeKey: string;
  accountKey: string;
}

export interface CodexAccountReadRetryAdmission {
  assertDispatchable(): void;
  revalidate(): Promise<() => void>;
}

export const codexAccountReadRetryIdentities = new WeakMap<object, CodexAccountReadRetryIdentity>();
export const codexAccountReadRetryAttempt = new AsyncLocalStorage<{
  identity: CodexAccountReadRetryIdentity;
  admission?: CodexAccountReadRetryAdmission;
} | undefined>();

export function codexAccountReadRetryIdentityChanged(): Error {
  return new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The original Codex account requires login');
}

export class AccountServiceUnreachableError extends Error {
  override name = 'AccountServiceUnreachableError';
}

export function isAccountServiceUnreachable(error: unknown): error is AccountServiceUnreachableError {
  return error instanceof AccountServiceUnreachableError;
}

export class CodexAccountReadDeferred extends Error {
  constructor(
    readonly retryAt: number | undefined,
    readonly identity?: CodexAccountReadRetryIdentity,
  ) {
    super('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] The Codex account service is temporarily unreachable');
  }
}
