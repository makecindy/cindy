import { interruptedTurnResumeDelayMs } from './interruptedTurnAutoResume.js';

/**
 * Pure policy & backoff helpers for pre-dispatch `LAZY_CREATE_FAILED` recovery
 * on remote sessions (built-in providers, plugin engines `acp`, shared
 * providers, own remote computers, and Host scheduled remote device tasks).
 *
 * All per-session retry lease ownership (`clientId`, attempt token, fixed
 * 3-minute deadline, timer, wakeup subscription, cancellation, and projection)
 * lives directly inside `AgentInputCoordinator`.
 */

export const REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS = 5;
export const REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS = 6;
export const REMOTE_STARTUP_WINDOW_MS = 3 * 60_000;

export function remoteStartupRestartMaxAttempts(restarting: boolean): number {
  return restarting
    ? REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS
    : REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS;
}

/**
 * Pure backoff delay for a queue-head startup retry attempt, clamped to the
 * remaining fixed 3-minute deadline window so a scheduled wakeup never fires
 * past the budget.
 */
export function remoteStartupRestartBackoffMs(
  attempt: number,
  remainingMs: number,
  delayMs: (attempt: number) => number = interruptedTurnResumeDelayMs,
): number {
  return Math.min(Math.max(0, delayMs(attempt)), Math.max(0, remainingMs));
}
