import { interruptedTurnResumeDelayMs } from './interruptedTurnAutoResume.js';

export const REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS = 5;
export const REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS = 6;
export const REMOTE_STARTUP_WINDOW_MS = 3 * 60_000;

export function remoteStartupRestartMaxAttempts(restarting: boolean): number {
  return restarting
    ? REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS
    : REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS;
}

export function remoteStartupRestartBackoffMs(
  attempt: number,
  remainingMs: number,
  delayMs: (attempt: number) => number = interruptedTurnResumeDelayMs,
): number {
  return Math.min(Math.max(0, delayMs(attempt)), Math.max(0, remainingMs));
}
