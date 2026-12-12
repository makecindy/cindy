export const HOST_START_FAILURE_REASONS = [
  'HOST_PROFILE_IN_USE_BY_DESKTOP',
  'HOST_ACCOUNT_MISMATCH',
  'HOST_DATABASE_LOCKED',
  'HOST_DATABASE_UNAVAILABLE',
  'HOST_SIGN_IN_SERVICE_UNREACHABLE',
  'HOST_START_FAILED',
] as const;

export type HostStartFailureReason = (typeof HOST_START_FAILURE_REASONS)[number];

export interface HostUnavailable {
  reason: HostStartFailureReason;
}

export const HOST_NOT_STARTED = 'HOST_NOT_STARTED';

export function readHostUnavailableReason(state: { hostUnavailable?: unknown } | null | undefined): HostStartFailureReason | null {
  const value = state?.hostUnavailable;
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { reason?: unknown }).reason;
  if (typeof reason !== 'string' || !reason) return null;
  return (HOST_START_FAILURE_REASONS as readonly string[]).includes(reason)
    ? reason as HostStartFailureReason
    : 'HOST_START_FAILED';
}

export function hostStartFailureMessageKeys(reason: HostStartFailureReason): { body: string; action: string | null } {
  if (reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
    return { body: 'logic.errors.hostProfileInUseByDesktopAtStart', action: null };
  }
  return { body: `login.hostUnavailable.reasons.${reason}.body`, action: `login.hostUnavailable.reasons.${reason}.action` };
}
