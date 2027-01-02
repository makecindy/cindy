import type {
  AccountDeletionAvailability,
  AccountDeletionStatus,
  AuthFlowState,
  VerificationKind,
} from '@cindy/auth-client';

export type DesktopLoginAction =
  | { type: 'reset' }
  | { type: 'back' }
  | { type: 'cancel-browser' }
  | { type: 'discover'; email: string }
  | { type: 'discover-sso-org'; org: string }
  | { type: 'confirm-sso-realm' }
  | { type: 'cancel-sso-realm' }
  | { type: 'request-code'; kind: VerificationKind; identifier: string; captchaToken?: string }
  | { type: 'verify-code'; kind: VerificationKind; identifier: string; code: string }
  | {
      type: 'start-browser';
      kind: 'social' | 'sso';
      providerOrConnectionId: string;
      label: string;
    }
  | { type: 'select-account'; accountId: string }
  | { type: 'request-sso-verification-code' }
  | { type: 'verify-sso-verification'; code: string }
  | { type: 'request-binding-code'; contact: string }
  | { type: 'verify-binding'; contact: string; code: string }
  | { type: 'confirm-signup' };

export type DesktopQrHandoffResult =
  | { success: true; handoffId: string; payload: string; expiresAt: string }
  | { success: false; code: string };

export type DesktopQrHandoffStateResult =
  | {
      success: true;
      status: 'pending' | 'claimed' | 'approved' | 'denied' | 'expired';
      expiresAt?: string;
      requester?: { clientType: 'desktop' | 'mobile' | 'web'; deviceName?: string; platform?: string };
    }
  | { success: false; code: string; retryAt?: number };

export type DesktopQrHandoffDecisionResult = { success: true } | { success: false; code: string };

export type DesktopLoginState = (AuthFlowState | { step: 'entry' }) & {
  retryAt?: number;
  httpStatus?: number;
  canRetrySavedLogin?: boolean;
};

export type DesktopLoginActionResult =
  | { success: true; state: DesktopLoginState }
  | { success: false; code: string; state: DesktopLoginState | null; retryAt?: number };

export const LOGIN_PREPARING_UNLOCK_TIMEOUT_MS = 30_000;

export type SettledDesktopLoginActionResult =
  | { success: true; state: DesktopLoginState }
  | { success: false; code: string; state: DesktopLoginState; retryAt?: number };

export function loginPreparingErrorState(
  code = 'AUTH_SERVICE_UNAVAILABLE',
  retryAt?: number,
  httpStatus?: number,
): Extract<DesktopLoginState, { step: 'error' }> {
  return {
    step: 'error',
    code,
    recoverTo: 'identifier',
    ...(code === 'INVALID_RESPONSE' && Number.isInteger(httpStatus) && httpStatus! >= 400 && httpStatus! <= 599
      ? { httpStatus } : {}),
    ...(code === 'RATE_LIMITED' && retryAt !== undefined ? { retryAt } : {}),
  };
}

export function settleDesktopLoginResult(
  result: DesktopLoginActionResult,
): SettledDesktopLoginActionResult {
  if (result.state) {
    return result.success
      ? { success: true, state: result.state }
      : { ...result, state: result.state };
  }
  const code = result.success === false ? result.code : 'AUTH_SERVICE_UNAVAILABLE';
  return { ...result, success: false, code, state: loginPreparingErrorState(code) };
}

export async function awaitDesktopLoginStateLoad(
  getLoginState: () => Promise<DesktopLoginActionResult>,
  timeoutMs: number = LOGIN_PREPARING_UNLOCK_TIMEOUT_MS,
): Promise<SettledDesktopLoginActionResult> {
  const load = getLoginState().then(settleDesktopLoginResult, () => ({
    success: false as const,
    code: 'AUTH_SERVICE_UNAVAILABLE',
    state: loginPreparingErrorState(),
  }));
  if (timeoutMs <= 0) return load;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<SettledDesktopLoginActionResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({
        success: false,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        state: loginPreparingErrorState(),
      });
    }, timeoutMs);
  });
  try {
    return await Promise.race([load, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface DesktopSavedAccount {
  accountKey: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  kind: 'personal' | 'org';
  orgName: string | null;
  orgLogoUrl: string | null;
  isCurrent: boolean;
}

export type AccountLeavePreview = { leaveAction: 'logout' | 'add-account' } | { leaveAction: 'switch'; accountKey: string };
export interface SharedExecutionConfirmation {
  sharedExecutionConfirmed?: true;
  sharedExecutionReceipt?: string;
}

export interface DesktopAccountSwitcherSnapshot {
  hasSharedExecution?: true;
  sharedExecutionReceipt?: string;
  accounts: DesktopSavedAccount[];
  mutationAllowed: boolean;
}

export interface DesktopAccountDeletionChallenge {
  challengeId: string;
  channel: 'email' | 'sms';
  maskedTarget: string;
  expiresAt: string;
}

export interface DesktopAccountDeletionConfirmInput {
  challengeId: string;
  code: string;
}

export type DesktopAccountDeletionResult<T> =
  { success: true; value: T } | { success: false; code: string };

export type DesktopAccountDeletionAvailabilityResult =
  DesktopAccountDeletionResult<AccountDeletionAvailability>;
export type DesktopAccountDeletionChallengeResult =
  DesktopAccountDeletionResult<DesktopAccountDeletionChallenge>;
export type DesktopAccountDeletionConfirmResult =
  DesktopAccountDeletionResult<AccountDeletionStatus>;
export type DesktopAccountDeletionStatusResult =
  DesktopAccountDeletionResult<AccountDeletionStatus | null>;

export type DesktopContactChangeType = 'phone' | 'email';

export interface DesktopContactChangeAvailability {
  available: boolean;
  type: DesktopContactChangeType | null;
}

export interface DesktopContactChangeCodeSent {
  channel: 'email' | 'sms';
  maskedTarget: string;
}

export interface DesktopContactChangeVerified {
  type: DesktopContactChangeType;
}

export interface DesktopContactChangeCompleted {
  type: DesktopContactChangeType;
  maskedValue: string;
}

export type DesktopContactChangeResult<T> =
  | { success: true; value: T }
  | { success: false; code: string; retryAt?: number };

const MAX_CONTACT_VALUE_LENGTH = 254;

export function parseDesktopContactChangeCode(value: unknown): string | null {
  return typeof value === 'string' && /^\d{6}$/.test(value) ? value : null;
}

export function parseDesktopContactChangeValue(
  type: DesktopContactChangeType,
  value: unknown,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CONTACT_VALUE_LENGTH) return null;
  if (type === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : null;
  const compact = trimmed.replace(/[\s-]/g, '');
  return /^\+?\d{6,15}$/.test(compact) ? compact : null;
}

const MAX_IDENTIFIER_LENGTH = 320;
const MAX_OPAQUE_ID_LENGTH = 256;
const MAX_CODE_LENGTH = 32;
const MAX_CAPTCHA_TOKEN_LENGTH = 2048;
const MAX_ORG_IDENTIFIER_LENGTH = 253;
const MAX_ACCOUNT_KEY_LENGTH = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isVerificationKind(value: unknown): value is VerificationKind {
  return value === 'email' || value === 'phone';
}

export function parseDesktopLoginAction(value: unknown): DesktopLoginAction | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null;

  switch (value.type) {
    case 'reset':
      return { type: 'reset' };
    case 'back':
      return { type: 'back' };
    case 'cancel-browser':
      return { type: 'cancel-browser' };
    case 'discover':
      return isBoundedString(value.email, MAX_IDENTIFIER_LENGTH)
        ? { type: 'discover', email: value.email }
        : null;
    case 'discover-sso-org':
      return isBoundedString(value.org, MAX_ORG_IDENTIFIER_LENGTH)
        ? { type: 'discover-sso-org', org: value.org }
        : null;
    case 'confirm-sso-realm':
      return { type: 'confirm-sso-realm' };
    case 'cancel-sso-realm':
      return { type: 'cancel-sso-realm' };
    case 'request-code': {
      if (
        !isVerificationKind(value.kind) ||
        !isBoundedString(value.identifier, MAX_IDENTIFIER_LENGTH)
      ) {
        return null;
      }
      if (value.captchaToken === undefined) {
        return { type: 'request-code', kind: value.kind, identifier: value.identifier };
      }
      return isBoundedString(value.captchaToken, MAX_CAPTCHA_TOKEN_LENGTH)
        ? {
            type: 'request-code',
            kind: value.kind,
            identifier: value.identifier,
            captchaToken: value.captchaToken,
          }
        : null;
    }
    case 'verify-code':
      return isVerificationKind(value.kind) &&
        isBoundedString(value.identifier, MAX_IDENTIFIER_LENGTH) &&
        isBoundedString(value.code, MAX_CODE_LENGTH)
        ? {
            type: 'verify-code',
            kind: value.kind,
            identifier: value.identifier,
            code: value.code,
          }
        : null;
    case 'start-browser':
      return (value.kind === 'social' || value.kind === 'sso') &&
        isBoundedString(value.providerOrConnectionId, MAX_OPAQUE_ID_LENGTH) &&
        isBoundedString(value.label, MAX_OPAQUE_ID_LENGTH)
        ? {
            type: 'start-browser',
            kind: value.kind,
            providerOrConnectionId: value.providerOrConnectionId,
            label: value.label,
          }
        : null;
    case 'select-account':
      return isBoundedString(value.accountId, MAX_OPAQUE_ID_LENGTH)
        ? { type: 'select-account', accountId: value.accountId }
        : null;
    case 'request-sso-verification-code':
      return { type: 'request-sso-verification-code' };
    case 'verify-sso-verification':
      return isBoundedString(value.code, MAX_CODE_LENGTH)
        ? { type: 'verify-sso-verification', code: value.code }
        : null;
    case 'request-binding-code':
      return isBoundedString(value.contact, MAX_IDENTIFIER_LENGTH)
        ? { type: 'request-binding-code', contact: value.contact }
        : null;
    case 'verify-binding':
      return isBoundedString(value.contact, MAX_IDENTIFIER_LENGTH) &&
        isBoundedString(value.code, MAX_CODE_LENGTH)
        ? { type: 'verify-binding', contact: value.contact, code: value.code }
        : null;
    case 'confirm-signup':
      return { type: value.type };
    default:
      return null;
  }
}

export function parseDesktopQrHandoffId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

export function parseDesktopAccountKey(value: unknown): string | null {
  return isBoundedString(value, MAX_ACCOUNT_KEY_LENGTH) ? value : null;
}

export function parseDesktopAccountDeletionConfirmInput(
  value: unknown,
): DesktopAccountDeletionConfirmInput | null {
  if (!isRecord(value)) return null;
  if (!isBoundedString(value.challengeId, MAX_OPAQUE_ID_LENGTH)) return null;
  if (typeof value.code !== 'string' || !/^\d{6}$/.test(value.code)) return null;
  return { challengeId: value.challengeId, code: value.code };
}
