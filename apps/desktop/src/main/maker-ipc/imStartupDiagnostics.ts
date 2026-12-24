import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { SESSION_UNAVAILABLE_CODES } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import { HOST_SEND_FAILURE_CODES, sanitizeSendOutcomeError } from '../maker-host/send-outcome.js';

export type ImStartupStage =
  | 'im.bootstrap.init'
  | 'im.bootstrap.guard'
  | 'im.bootstrap.active-reuse'
  | 'im.bootstrap.scheduled'
  | 'im.bootstrap.prepare'
  | 'im.bootstrap.prepare-retry'
  | 'im.bootstrap.snapshot'
  | 'im.bootstrap.existing-recovery'
  | 'im.bootstrap.account-precheck'
  | 'im.bootstrap.start-session'
  | 'im.bootstrap.start-session-retry'
  | 'im.bootstrap.session-entry'
  | 'im.wire.before-create-session'
  | 'im.wire.create-session'
  | 'im.wire.after-create-session'
  | 'im.wire.reject';

type SanitizedStartupErrorCode = NonNullable<ReturnType<typeof sanitizeSendOutcomeError>['errorCode']>;
type AllowedErrorCode = SanitizedStartupErrorCode | 'IM_ACCOUNT_SCOPE_CLOSED' | 'unknown_startup_failure'
  | 'provider_quota_limit' | 'remote_unavailable' | 'missing_auth' | 'aborted' | 'credential_mode_switch'
  | 'subscription_account_error' | 'sign_in_required' | 'subscription_account_unavailable';

const ALLOWED_REASON_CODES: ReadonlySet<string> = new Set<AllowedErrorCode>([
  ...HOST_SEND_FAILURE_CODES,
  ...SESSION_UNAVAILABLE_CODES,
  'PRECONDITION_FAILED',
  'SESSION_CLEANUP_PENDING',
  'IM_ACCOUNT_SCOPE_CLOSED',
  'unknown_startup_failure',
  'provider_quota_limit',
  'remote_unavailable',
  'missing_auth',
  'aborted',
  'credential_mode_switch',
  'subscription_account_error',
  'sign_in_required',
  'subscription_account_unavailable',
]);

const IM_ACCOUNT_SCOPE_CLOSED_CODE = 'IM_ACCOUNT_SCOPE_CLOSED';
const log = createLogger('im-session-startup');
const diagnosticsStorage = new AsyncLocalStorage<{ sessionId?: string }>();

export function hashLogSessionId(sessionId: string): string {
  return `session:${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ABORT_ERR');
}

export function safeImStartupErrorCode(error: unknown, reason?: string): AllowedErrorCode {
  if (reason && ALLOWED_REASON_CODES.has(reason)) return reason as AllowedErrorCode;
  if (error && typeof error === 'object' && 'code' in error && error.code === IM_ACCOUNT_SCOPE_CLOSED_CODE) {
    return IM_ACCOUNT_SCOPE_CLOSED_CODE;
  }
  return sanitizeSendOutcomeError(error).errorCode ?? 'unknown_startup_failure';
}

function emitImStartupEvent(
  sessionId: string | undefined,
  stage: ImStartupStage,
  outcome: 'success' | 'failure' | 'cancelled',
  errorCode?: AllowedErrorCode,
): void {
  const payload = {
    kind: 'im-session-startup',
    ...(sessionId ? { sessionId: hashLogSessionId(sessionId) } : {}),
    stage,
    outcome,
    at: Date.now(),
    ...(errorCode ? { errorCode } : {}),
  };
  log.debug(`im-session-startup ${JSON.stringify(payload)}`);
}

export function recordImStartupSuccess(sessionId: string | undefined, stage: ImStartupStage): void {
  emitImStartupEvent(sessionId, stage, 'success');
}

export function recordImStartupFailure(
  sessionId: string | undefined,
  stage: ImStartupStage,
  error: unknown,
  options?: { reason?: string; signal?: AbortSignal },
): void {
  if (options?.signal?.aborted || isAbortError(error)) {
    emitImStartupEvent(sessionId, stage, 'cancelled');
    return;
  }
  emitImStartupEvent(sessionId, stage, 'failure', safeImStartupErrorCode(error, options?.reason));
}

export function runWithImStartupDiagnostics<T>(sessionId: string | undefined, operation: () => T): T {
  return diagnosticsStorage.run({ sessionId }, operation);
}

export function enterImBootstrapSession(): void {
  const context = diagnosticsStorage.getStore();
  if (context) recordImStartupSuccess(context.sessionId, 'im.bootstrap.session-entry');
}

export async function traceImStartupContextStage<T>(
  stage: ImStartupStage,
  operation: () => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  const context = diagnosticsStorage.getStore();
  if (!context) return await operation();
  try {
    const result = await operation();
    recordImStartupSuccess(context.sessionId, stage);
    return result;
  } catch (error) {
    recordImStartupFailure(context.sessionId, stage, error, { signal });
    throw error;
  }
}
