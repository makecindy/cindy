export interface AccountRateLimitWindow {
  usedPercent: number;
  windowMinutes?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface AccountCreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string | null;
}

export interface AccountRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: AccountRateLimitWindow | null;
  secondary?: AccountRateLimitWindow | null;
  credits?: AccountCreditsSnapshot | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}

export function normalizeAccountRateLimitSnapshot(
  snapshot: AccountRateLimitSnapshot,
): AccountRateLimitSnapshot {
  const primary = normalizeAccountRateLimitWindow(snapshot.primary);
  const secondary = normalizeAccountRateLimitWindow(snapshot.secondary);
  if (primary === snapshot.primary && secondary === snapshot.secondary) return snapshot;
  return { ...snapshot, primary, secondary };
}

function normalizeAccountRateLimitWindow(
  window: AccountRateLimitWindow | null | undefined,
): AccountRateLimitWindow | null | undefined {
  if (!window || window.windowMinutes != null || window.windowDurationMins == null) return window;
  return { ...window, windowMinutes: window.windowDurationMins };
}

export type AccountRateLimitResetCreditStatus =
  | 'available'
  | 'redeeming'
  | 'redeemed'
  | 'unknown';

export type AccountRateLimitResetType = 'codexRateLimits' | 'unknown';

export interface AccountRateLimitResetCredit {
  id: string;
  resetType: AccountRateLimitResetType;
  status: AccountRateLimitResetCreditStatus;
  grantedAt: number;
  expiresAt: number | null;
  title: string | null;
  description: string | null;
}

export interface AccountRateLimitResetCreditsSummary {
  availableCount: number | bigint;
  credits: AccountRateLimitResetCredit[] | null;
}

export interface AccountRateLimitsResponse {
  rateLimits: AccountRateLimitSnapshot;
  rateLimitsByLimitId: Record<string, AccountRateLimitSnapshot> | null;
  rateLimitResetCredits: AccountRateLimitResetCreditsSummary | null;
}

export interface ConsumeAccountRateLimitResetCreditParams {
  idempotencyKey: string;
  creditId?: string | null;
}

export type ConsumeAccountRateLimitResetCreditOutcome =
  | 'reset'
  | 'nothingToReset'
  | 'noCredit'
  | 'alreadyRedeemed';

export interface ConsumeAccountRateLimitResetCreditResponse {
  outcome: ConsumeAccountRateLimitResetCreditOutcome;
}
