export const HOST_START_FAILURE_REASONS = [
  'HOST_PROFILE_IN_USE_BY_DESKTOP',
  'HOST_ACCOUNT_MISMATCH',
  'HOST_DATABASE_LOCKED',
  'HOST_DATABASE_UNAVAILABLE',
  'HOST_SIGN_IN_SERVICE_UNREACHABLE',
  'HOST_SIGN_IN_UNREADABLE',
  'HOST_START_FAILED',
] as const;

export type HostStartFailureReason = (typeof HOST_START_FAILURE_REASONS)[number];

export interface HostUnavailable {
  reason: HostStartFailureReason;
  hasMultipleAccounts?: boolean;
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

export function readHostUnavailable(state: { hostUnavailable?: unknown } | null | undefined): HostUnavailable | null {
  const reason = readHostUnavailableReason(state);
  if (!reason) return null;
  const value = state?.hostUnavailable as { hasMultipleAccounts?: unknown } | undefined;
  return reason === 'HOST_SIGN_IN_UNREADABLE' && value?.hasMultipleAccounts === true
    ? { reason, hasMultipleAccounts: true }
    : { reason };
}

export function hostStartFailureMessageKeys(
  reason: HostStartFailureReason,
  options?: { hasMultipleAccounts?: boolean },
): { title: string; body: string; action: string | null } {
  if (reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
    return {
      title: 'login.hostUnavailable.title',
      body: 'logic.errors.hostProfileInUseByDesktopAtStart',
      action: null,
    };
  }
  if (reason === 'HOST_SIGN_IN_UNREADABLE') {
    return {
      title: 'login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.title',
      body: 'login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.body',
      action: options?.hasMultipleAccounts
        ? 'login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.multipleAccounts'
        : null,
    };
  }
  if (reason === 'HOST_SIGN_IN_SERVICE_UNREACHABLE') {
    return {
      title: 'login.recoveringTitle',
      body: 'login.hostUnavailable.reasons.HOST_SIGN_IN_SERVICE_UNREACHABLE.body',
      action: 'login.recoveringSubtitle',
    };
  }
  return {
    title: 'login.hostUnavailable.title',
    body: `login.hostUnavailable.reasons.${reason}.body`,
    action: `login.hostUnavailable.reasons.${reason}.action`,
  };
}
