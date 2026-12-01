import {
  providerOAuthContract,
  type AgentKind,
  type Provider,
  type ProviderView,
} from '@cindy/model-providers';

export const GITHUB_COPILOT_QUOTA_IDS = [
  'premium_interactions',
  'chat',
  'completions',
] as const;
export type GithubCopilotQuotaId = (typeof GITHUB_COPILOT_QUOTA_IDS)[number];

export const GITHUB_COPILOT_ACCOUNT_ORIGINS = [
  'https://api.githubcopilot.com',
  'https://api.individual.githubcopilot.com',
  'https://api.business.githubcopilot.com',
  'https://api.enterprise.githubcopilot.com',
] as const;

export const GITHUB_COPILOT_USAGE_ENDPOINT = 'https://api.github.com/copilot_internal/user';
export const GITHUB_COPILOT_DASHBOARD_URL = 'https://github.com/settings/copilot';

export interface GithubCopilotUsageWindow {
  id: GithubCopilotQuotaId;
  usedPercent: number;
  /** Remaining allowance when reported by upstream; null when omitted. */
  remaining: number | null;
  /** Monthly allowance when reported by upstream; null when omitted. */
  entitlement: number | null;
  overagePermitted: boolean;
  overageCount: number;
  /** Epoch milliseconds; null when upstream omitted or returned an invalid reset. */
  resetsAt: number | null;
}

export interface GithubCopilotUsageSnapshot {
  kind: 'github-copilot-quota';
  planLabel: string | null;
  windows: GithubCopilotUsageWindow[];
  /** Unlimited buckets included in the plan (for example chat / completions on Business & Pro). */
  included: GithubCopilotQuotaId[];
  fetchedAt: number;
}

/** Resolve only official GitHub Copilot account roots, never a custom path or user proxy. */
export function githubCopilotUsageEndpoint(upstream: string): string | null {
  try {
    const url = new URL(upstream);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) {
      return null;
    }
    if (!(GITHUB_COPILOT_ACCOUNT_ORIGINS as readonly string[]).includes(url.origin)) return null;
    if (url.pathname !== '' && url.pathname !== '/') return null;
    return GITHUB_COPILOT_USAGE_ENDPOINT;
  } catch {
    return null;
  }
}

export function isGithubCopilotProvider(
  provider: Provider | ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  if (!provider || provider.auth?.method !== 'oauth' || !provider.auth.oauth) return false;
  if (providerOAuthContract(provider.auth.oauth) !== 'copilot') return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(
    (route) => route && !route.disabled && githubCopilotUsageEndpoint(route.upstream) !== null,
  );
}

export function isGithubCopilotProviderView(
  provider: ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  return isGithubCopilotProvider(provider, agent);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function parseResetTimestamp(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    const numeric = parseFiniteNumber(candidate);
    if (numeric !== null && numeric > 0) {
      return numeric > 10_000_000_000 ? numeric : numeric * 1000;
    }
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

export function formatGithubCopilotPlanLabel(
  rawPlan: unknown,
  accessTypeSku?: unknown,
  limitedUserOnly = false,
): string | null {
  const plan = typeof rawPlan === 'string' ? rawPlan.trim().toLowerCase() : '';
  const sku = typeof accessTypeSku === 'string' ? accessTypeSku.trim().toLowerCase() : '';
  if (sku.includes('free_limited') || plan === 'free') return 'Free';
  if (plan === 'business') return 'Business';
  if (plan === 'enterprise') return 'Enterprise';
  if (plan === 'individual_pro') return 'Pro+';
  if (plan === 'individual') return limitedUserOnly ? 'Free' : 'Pro';
  if (!plan) return limitedUserOnly ? 'Free' : null;
  return plan
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function parseSnapshotBucket(
  id: GithubCopilotQuotaId,
  value: unknown,
  resetsAt: number | null,
): { included: true } | { included: false; window: GithubCopilotUsageWindow } {
  if (!isRecord(value)) throw new Error('invalid GitHub Copilot quota snapshot');
  if (value.unlimited === true) return { included: true };

  const entitlementRaw = parseFiniteNumber(value.entitlement);
  const entitlement = entitlementRaw !== null && entitlementRaw >= 0 ? entitlementRaw : null;
  const remainingRaw = parseFiniteNumber(value.remaining) ?? parseFiniteNumber(value.quota_remaining);
  const remaining = remainingRaw !== null ? Math.max(0, remainingRaw) : null;
  const percentRemaining = parseFiniteNumber(value.percent_remaining);

  let usedPercent: number;
  if (entitlement === 0 && (remaining === null || remaining <= 0)) {
    usedPercent = 100;
  } else if (percentRemaining !== null) {
    usedPercent = clampPercent(100 - percentRemaining);
  } else if (entitlement !== null && entitlement > 0 && remainingRaw !== null) {
    usedPercent = clampPercent(((entitlement - remainingRaw) / entitlement) * 100);
  } else {
    throw new Error('invalid GitHub Copilot quota meter');
  }

  const overageRaw = parseFiniteNumber(value.overage_count);
  return {
    included: false,
    window: {
      id,
      usedPercent,
      remaining,
      entitlement,
      overagePermitted: value.overage_permitted === true,
      overageCount: overageRaw !== null && overageRaw > 0 ? overageRaw : 0,
      resetsAt,
    },
  };
}

/**
 * Parse GitHub Copilot `/copilot_internal/user` quota response across Business,
 * Enterprise, Pro / Pro+, and Free (`limited_user_quotas`) accounts.
 */
export function parseGithubCopilotUsage(
  value: unknown,
  fetchedAt: number,
): GithubCopilotUsageSnapshot {
  if (!isRecord(value)) throw new Error('invalid GitHub Copilot usage response');

  const snapshots = value.quota_snapshots;
  const limitedQuotas = value.limited_user_quotas;
  const monthlyQuotas = value.monthly_quotas;
  const hasSnapshots = isRecord(snapshots);
  const hasLimitedQuotas = isRecord(limitedQuotas);
  const hasPlan = typeof value.copilot_plan === 'string' && value.copilot_plan.trim().length > 0;

  if (snapshots !== undefined && snapshots !== null && !hasSnapshots) {
    throw new Error('invalid GitHub Copilot quota_snapshots');
  }
  if (limitedQuotas !== undefined && limitedQuotas !== null && !hasLimitedQuotas) {
    throw new Error('invalid GitHub Copilot limited_user_quotas');
  }
  if (!hasSnapshots && !hasLimitedQuotas && !hasPlan) {
    throw new Error('invalid GitHub Copilot usage response');
  }

  const windows: GithubCopilotUsageWindow[] = [];
  const included: GithubCopilotQuotaId[] = [];
  let usedLimitedFallback = false;

  if (hasSnapshots) {
    const resetsAt = parseResetTimestamp(
      value.quota_reset_date_utc,
      value.quota_reset_date,
      value.limited_user_reset_date_utc,
      value.limited_user_reset_date,
    );
    for (const id of GITHUB_COPILOT_QUOTA_IDS) {
      const bucket = snapshots[id];
      if (bucket == null) continue;
      const parsed = parseSnapshotBucket(id, bucket, resetsAt);
      if (parsed.included) included.push(id);
      else windows.push(parsed.window);
    }
  }
  if (windows.length === 0 && included.length === 0 && hasLimitedQuotas) {
    usedLimitedFallback = true;
    const resetsAt = parseResetTimestamp(
      value.limited_user_reset_date_utc,
      value.limited_user_reset_date,
      value.quota_reset_date_utc,
      value.quota_reset_date,
    );
    const monthly = isRecord(monthlyQuotas) ? monthlyQuotas : null;
    for (const id of ['chat', 'completions'] as const) {
      const remainingVal = parseFiniteNumber(limitedQuotas[id]);
      if (remainingVal === null) continue;
      const entitlementVal = monthly ? parseFiniteNumber(monthly[id]) : null;
      if (entitlementVal === null || entitlementVal <= 0) {
        throw new Error('invalid GitHub Copilot monthly_quotas');
      }
      windows.push({
        id,
        usedPercent: clampPercent(((entitlementVal - remainingVal) / entitlementVal) * 100),
        remaining: Math.max(0, remainingVal),
        entitlement: entitlementVal,
        overagePermitted: false,
        overageCount: 0,
        resetsAt,
      });
    }
  }

  return {
    kind: 'github-copilot-quota',
    planLabel: formatGithubCopilotPlanLabel(
      value.copilot_plan,
      value.access_type_sku ?? value.sku,
      usedLimitedFallback,
    ),
    windows,
    included,
    fetchedAt,
  };
}
