import crypto from 'node:crypto';

import type { DesktopAuthorizationPoll } from '@cindy/auth-client';

import type { AuthLoopbackResult } from './authLoopbackCallback';

export interface DesktopPollCredentials {
  clientState: string;
  pollSecret: string;
}

export function deriveClientStateFromPollSecret(pollSecret: string): string {
  return crypto.createHash('sha256').update(pollSecret, 'utf8').digest('base64url');
}

export function createDesktopPollCredentials(): DesktopPollCredentials {
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  return { pollSecret, clientState: deriveClientStateFromPollSecret(pollSecret) };
}

export const HOSTED_CALLBACK_POLL_FAST_INTERVAL_MS = 1_000;
export const HOSTED_CALLBACK_POLL_SLOW_INTERVAL_MS = 2_000;
export const HOSTED_CALLBACK_POLL_BACKOFF_AFTER_MS = 30_000;
export const DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES = 8;

const FALLBACK_POLL_ERROR_CODE = 'AUTH_REQUEST_FAILED';

export function hostedCallbackPollDelayMs(elapsedMs: number): number {
  return elapsedMs >= HOSTED_CALLBACK_POLL_BACKOFF_AFTER_MS
    ? HOSTED_CALLBACK_POLL_SLOW_INTERVAL_MS
    : HOSTED_CALLBACK_POLL_FAST_INTERVAL_MS;
}

export function mapDesktopAuthorizationPoll(
  poll: DesktopAuthorizationPoll,
): AuthLoopbackResult | null {
  switch (poll.status) {
    case 'pending':
      return null;
    case 'ok':
      return { code: poll.code };
    case 'error':
      return { error: poll.error };
    case 'expired':
      return { error: 'INVALID_AUTH_CODE' };
  }
}

export function pollErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : FALLBACK_POLL_ERROR_CODE;
}

export interface HostedCallbackPollingDeps {
  poll: () => Promise<DesktopAuthorizationPoll>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal: AbortSignal;
  timeoutMs: number;
  maxConsecutiveFailures?: number;
}

export async function runHostedCallbackPolling(
  deps: HostedCallbackPollingDeps,
): Promise<AuthLoopbackResult> {
  const maxFailures =
    deps.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES;
  const startedAt = deps.now();
  let consecutiveFailures = 0;

  for (;;) {
    if (deps.signal.aborted) return { error: 'USER_CANCELLED' };
    if (deps.now() - startedAt >= deps.timeoutMs) {
      return { error: 'REQUEST_TIMEOUT' };
    }

    try {
      const outcome = await deps.poll();
      consecutiveFailures = 0;
      const settled = mapDesktopAuthorizationPoll(outcome);
      if (settled) return settled;
    } catch (error) {
      if (deps.signal.aborted) return { error: 'USER_CANCELLED' };
      consecutiveFailures += 1;
      if (consecutiveFailures >= maxFailures) {
        return { error: pollErrorCode(error) };
      }
    }

    await deps.sleep(hostedCallbackPollDelayMs(deps.now() - startedAt));
  }
}
