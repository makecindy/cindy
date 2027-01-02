import { AsyncLocalStorage } from 'node:async_hooks';
import type { CodexAccountReadRetryIdentity } from '@cindy/maker-core';
export type { CodexAccountReadRetryIdentity } from '@cindy/maker-core';

export type CodexAccountReadRetryGuard = CodexAccountReadRetryIdentity | 'unverified';

export const codexAccountReadRetryIdentities = new WeakMap<object, CodexAccountReadRetryGuard>();
export interface CodexSourceDeparture {
  readonly leftByUser: boolean;
  readonly everLeft: boolean;
}

export interface CodexAccountReadRetry {
  readonly identity: CodexAccountReadRetryIdentity;
  readonly departure?: CodexSourceDeparture;
}

interface CodexAccountReadRetryAttempt {
  retries: readonly CodexAccountReadRetry[];
}

const codexAccountReadRetryAttempt = new AsyncLocalStorage<CodexAccountReadRetryAttempt | undefined>();

export function currentCodexAccountReadRetryIdentity(source: CodexAccountSource): CodexAccountReadRetryIdentity | undefined {
  const retries = codexAccountReadRetryAttempt.getStore()?.retries ?? [];
  const retry = retries.find(({ identity }) => isLocalCodexSource(source, identity.providerId))
    ?? retries.find(({ departure }) => !departure?.leftByUser);
  return retry?.departure?.everLeft ? { ...retry.identity, nativeKey: undefined } : retry?.identity;
}

export interface CodexAccountSource {
  agentKind?: string | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  deviceHosted?: boolean;
}

export type IsAwaitingCodexAccount = (sessionId: string, source: CodexAccountSource) => boolean;

export function isLocalCodexSource(source: CodexAccountSource, providerId: string): boolean {
  return source.agentKind === 'codex' && !source.remoteHostId && !source.deviceHosted
    && (!source.agentDeviceId || source.agentDeviceId === 'local')
    && (source.providerId ?? 'openai') === providerId;
}

export function runCodexAccountReadRetry<T>(
  retries: readonly CodexAccountReadRetry[],
  send: () => Promise<T>,
): Promise<T> {
  if (!retries.length) return codexAccountReadRetryAttempt.run(undefined, send);
  const attempt: CodexAccountReadRetryAttempt = { retries };
  return codexAccountReadRetryAttempt.run(attempt, async () => {
    try {
      return await send();
    } finally {
      attempt.retries = [];
    }
  });
}

export function codexAccountReadRetryIdentityChanged(): Error {
  return new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The original Codex account requires login');
}

export class PluginAccountLoginError extends Error {
  constructor(readonly stage: 'login' | 'confirmation') {
    super('login_failed');
  }
}

export class AccountServiceUnreachableError extends Error {
  override name = 'AccountServiceUnreachableError';
}

export function isAccountServiceUnreachable(error: unknown): error is AccountServiceUnreachableError {
  return error instanceof AccountServiceUnreachableError;
}

export class CodexAccountReadRefusedError extends Error {
  override name = 'CodexAccountReadRefusedError';
}

export class CodexAccountReadClosedError extends AccountServiceUnreachableError {
  override name = 'CodexAccountReadClosedError';
}

export class CodexAccountReadDeferred extends Error {
  constructor(
    readonly retryAt: number | undefined,
    readonly identity?: CodexAccountReadRetryGuard,
  ) {
    super('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] The Codex account service is temporarily unreachable');
  }
}
