import { AsyncLocalStorage } from 'node:async_hooks';
import type { CodexAccountReadRetryIdentity } from '@cindy/maker-core';
export type { CodexAccountReadRetryIdentity } from '@cindy/maker-core';

export const codexAccountReadRetryIdentities = new WeakMap<object, CodexAccountReadRetryIdentity>();
export interface CodexSourceDeparture {
  leftByUser: boolean;
  everLeft: boolean;
}

interface CodexAccountReadRetryAttempt {
  identity?: CodexAccountReadRetryIdentity;
  departure?: Readonly<CodexSourceDeparture>;
  released?: boolean;
}

const codexAccountReadRetryAttempt = new AsyncLocalStorage<CodexAccountReadRetryAttempt | undefined>();

export function currentCodexAccountReadRetryIdentity(source: CodexAccountSource): CodexAccountReadRetryIdentity | undefined {
  const attempt = codexAccountReadRetryAttempt.getStore();
  if (!attempt?.identity) return undefined;
  const { identity, departure } = attempt;
  attempt.released = departure?.leftByUser === true && !isLocalCodexSource(source, identity.providerId);
  if (attempt.released) return undefined;
  return departure?.everLeft ? { ...identity, nativeKey: undefined } : identity;
}

export interface CodexAccountSource {
  agentKind?: string | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}

export type IsAwaitingCodexAccount = (sessionId: string, source: CodexAccountSource) => boolean;

export function isLocalCodexSource(source: CodexAccountSource, providerId: string): boolean {
  return source.agentKind === 'codex' && !source.remoteHostId
    && (!source.agentDeviceId || source.agentDeviceId === 'local')
    && (source.providerId ?? 'openai') === providerId;
}

export function runCodexAccountReadRetry<T>(
  identity: CodexAccountReadRetryIdentity | undefined,
  send: () => Promise<T>,
  departure?: Readonly<CodexSourceDeparture>,
  onSettled?: (released: boolean) => void,
): Promise<T> {
  if (!identity) return codexAccountReadRetryAttempt.run(undefined, send);
  const attempt: CodexAccountReadRetryAttempt = { identity, departure };
  return codexAccountReadRetryAttempt.run(attempt, async () => {
    try {
      return await send();
    } finally {
      attempt.identity = undefined;
      if (attempt.released !== undefined) onSettled?.(attempt.released);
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

export class CodexAccountReadClosedError extends AccountServiceUnreachableError {
  override name = 'CodexAccountReadClosedError';
}

export class CodexAccountReadDeferred extends Error {
  constructor(
    readonly retryAt: number | undefined,
    readonly identity?: CodexAccountReadRetryIdentity,
  ) {
    super('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] The Codex account service is temporarily unreachable');
  }
}
