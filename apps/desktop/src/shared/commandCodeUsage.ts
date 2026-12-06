import type { AgentKind, Provider, ProviderView } from '@cindy/model-providers';

export const COMMAND_CODE_USAGE_WINDOWS = ['fiveHour', 'weekly', 'monthly'] as const;
export type CommandCodeUsageWindowId = (typeof COMMAND_CODE_USAGE_WINDOWS)[number];

export const COMMAND_CODE_API_ORIGIN = 'https://api.commandcode.ai';
export const COMMAND_CODE_CREDITS_ENDPOINT = `${COMMAND_CODE_API_ORIGIN}/alpha/billing/credits`;
export const COMMAND_CODE_SUBSCRIPTIONS_ENDPOINT = `${COMMAND_CODE_API_ORIGIN}/alpha/billing/subscriptions`;

export interface CommandCodeUsageSnapshot {
  kind: 'command-code-quota';
  planId: string | null;
  monthlyCredits: number;
  monthlyCreditsGranted: number | null;
  windows: Array<{
    id: CommandCodeUsageWindowId;
    usedPercent: number;
    /** Epoch milliseconds; null when the upstream omitted or returned an invalid reset. */
    resetsAt: number | null;
  }>;
  fetchedAt: number;
}

export interface CommandCodeSubscriptionInfo {
  planId: string;
  currentPeriodEnd: number | null;
}

/** Resolve only Command Code's official provider route, never a user proxy. */
export function commandCodeUsageEndpoint(upstream: string): string | null {
  try {
    const url = new URL(upstream);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.origin !== COMMAND_CODE_API_ORIGIN) return null;
    const normalizedPath = url.pathname.replace(/\/+$/, '');
    if (normalizedPath !== '/provider' && !normalizedPath.startsWith('/provider/')) return null;
    return COMMAND_CODE_CREDITS_ENDPOINT;
  } catch {
    return null;
  }
}

export function isCommandCodeProvider(
  provider: Provider | ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  if (!provider || provider.auth?.method !== 'apiKey') return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(
    (route) => route && !route.disabled && commandCodeUsageEndpoint(route.upstream) !== null,
  );
}

export function isCommandCodeProviderView(
  provider: ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  return isCommandCodeProvider(provider, agent);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseResetTimestamp(value: unknown): number | null {
  const numeric = parseFiniteNumber(value);
  if (numeric !== null && numeric > 0) {
    return numeric > 10_000_000_000 ? numeric : numeric * 1000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function parseRateWindow(
  value: unknown,
  id: 'fiveHour' | 'weekly',
): CommandCodeUsageSnapshot['windows'][number] | null {
  if (!isRecord(value)) return null;
  const cap = parseFiniteNumber(value.cap);
  if (cap === null || cap <= 0) return null;
  const used = parseFiniteNumber(value.used);
  if (used === null) return null;
  return {
    id,
    usedPercent: clampPercent((used / cap) * 100),
    resetsAt: parseResetTimestamp(value.resetAt),
  };
}

/**
 * Parse Command Code `/alpha/billing/subscriptions` response.
 * Returns null for an explicit free-tier `{ success: true, data: null }`.
 */
export function parseCommandCodeSubscription(value: unknown): CommandCodeSubscriptionInfo | null {
  if (!isRecord(value) || value.success !== true || !('data' in value)) {
    throw new Error('invalid Command Code subscriptions response');
  }
  if (value.data === null) return null;
  if (!isRecord(value.data)) {
    throw new Error('invalid Command Code subscription data');
  }
  const planId = typeof value.data.planId === 'string' ? value.data.planId.trim() : '';
  if (!planId) {
    throw new Error('missing Command Code subscription planId');
  }
  return {
    planId,
    currentPeriodEnd: parseResetTimestamp(value.data.currentPeriodEnd),
  };
}

/**
 * Parse Command Code `/alpha/billing/credits` response (optionally enriched by subscription period end).
 * Monthly quota uses only `monthlyCredits` / `monthlyCreditsGranted` and never mixes purchased credits.
 */
export function parseCommandCodeUsage(
  creditsValue: unknown,
  fetchedAt: number,
  subscription?: CommandCodeSubscriptionInfo | null,
): CommandCodeUsageSnapshot {
  if (!isRecord(creditsValue) || !isRecord(creditsValue.credits)) {
    throw new Error('invalid Command Code credits response');
  }
  const credits = creditsValue.credits;
  const monthlyRemaining = parseFiniteNumber(credits.monthlyCredits);
  if (monthlyRemaining === null) {
    throw new Error('missing Command Code monthlyCredits');
  }
  const windowLimits = isRecord(creditsValue.windowLimits)
    ? creditsValue.windowLimits
    : isRecord(credits.windowLimits)
      ? credits.windowLimits
      : null;

  const windows: CommandCodeUsageSnapshot['windows'] = [];
  const fiveHour = parseRateWindow(windowLimits?.fiveHour, 'fiveHour');
  if (fiveHour) windows.push(fiveHour);
  const weekly = parseRateWindow(windowLimits?.weekly, 'weekly');
  if (weekly) windows.push(weekly);

  const monthlyGranted = parseFiniteNumber(credits.monthlyCreditsGranted);
  if (monthlyGranted !== null && monthlyGranted > 0) {
    const used = monthlyGranted - monthlyRemaining;
    windows.push({
      id: 'monthly',
      usedPercent: clampPercent((used / monthlyGranted) * 100),
      resetsAt: subscription?.currentPeriodEnd ?? null,
    });
  }

  return {
    kind: 'command-code-quota',
    planId: subscription?.planId ?? null,
    monthlyCredits: monthlyRemaining,
    monthlyCreditsGranted: monthlyGranted,
    windows,
    fetchedAt,
  };
}
