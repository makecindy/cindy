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

export type GithubCopilotBillingUnit = 'ai-credits' | 'requests';
export type GithubCopilotPlanScope = 'individual' | 'organization';

export interface GithubCopilotUsageWindow {
  id: GithubCopilotQuotaId;
  /** Billing unit for this bucket: AI Credits when token_based_billing applies, otherwise requests/messages. */
  unit: GithubCopilotBillingUnit;
  usedPercent: number;
  /** Remaining allowance when reported by upstream; null when omitted (never extrapolated). */
  remaining: number | null;
  /** Monthly allowance when reported by upstream; null when omitted. */
  entitlement: number | null;
  overagePermitted: boolean;
  overageCount: number;
  /** Epoch milliseconds; null when upstream omitted or returned an invalid reset. */
  resetsAt: number | null;
}

export interface GithubCopilotPooledQuota {
  unit: GithubCopilotBillingUnit;
  /** Aggregate credits consumed when reported for an unmetered org shared pool; null when omitted. */
  creditsUsed: number | null;
  /** True only when upstream signals the pooled quota is exhausted and overage is not permitted. */
  depleted: boolean;
  /** Epoch milliseconds; per-bucket quota_reset_at preferred over account-level reset date. */
  resetsAt: number | null;
}

export interface GithubCopilotUsageSnapshot {
  kind: 'github-copilot-quota';
  planLabel: string | null;
  /** Individual subscription vs organization/enterprise managed seat. */
  planScope: GithubCopilotPlanScope;
  /** True when upstream declares token_based_billing (AI Credits). */
  tokenBasedBilling: boolean;
  /** Account-level reset epoch ms, retained even when no finite window is returned. */
  resetsAt: number | null;
  windows: GithubCopilotUsageWindow[];
  /** Organization shared pool state when premium_interactions has no individual numeric cap. */
  pooledQuota: GithubCopilotPooledQuota | null;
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
  if (sku === 'free_educational_quota' || plan === 'individual_edu') return 'Education';
  if (plan === 'business') return 'Business';
  if (plan === 'enterprise') return 'Enterprise';
  if (plan === 'individual_pro') return 'Pro+';
  if (plan === 'individual') return limitedUserOnly ? 'Free' : 'Pro';
  if (!plan) {
    if (sku.includes('enterprise')) return 'Enterprise';
    if (sku.includes('business')) return 'Business';
    return limitedUserOnly ? 'Free' : null;
  }
  return plan
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function resolvePlanScope(value: Record<string, unknown>): GithubCopilotPlanScope {
  const plan = typeof value.copilot_plan === 'string' ? value.copilot_plan.trim().toLowerCase() : '';
  const sku = typeof (value.access_type_sku ?? value.sku) === 'string'
    ? String(value.access_type_sku ?? value.sku).trim().toLowerCase()
    : '';
  const billableOwnerType = isRecord(value.billable_owner) && typeof value.billable_owner.account_type === 'string'
    ? value.billable_owner.account_type.trim().toLowerCase()
    : '';
  if (
    plan === 'business'
    || plan === 'enterprise'
    || sku.includes('business')
    || sku.includes('enterprise')
    || billableOwnerType === 'organization'
    || billableOwnerType === 'enterprise'
  ) {
    return 'organization';
  }
  return 'individual';
}

function resolveBucketUnit(
  id: GithubCopilotQuotaId,
  bucketTbb: boolean,
  explicitBucketTbb: boolean | undefined,
  isFreePlan: boolean,
): GithubCopilotBillingUnit {
  if (id === 'premium_interactions') return bucketTbb ? 'ai-credits' : 'requests';
  if (id === 'chat') return explicitBucketTbb === true || (bucketTbb && isFreePlan) ? 'ai-credits' : 'requests';
  // Inline code completions remain request/completion-based, not AI Credits.
  return 'requests';
}

type ParsedSnapshotBucket =
  | { kind: 'included' }
  | { kind: 'skipped' }
  | { kind: 'pooled'; pooledQuota: GithubCopilotPooledQuota; bucketTbb: boolean }
  | { kind: 'window'; window: GithubCopilotUsageWindow; bucketTbb: boolean };

function parseSnapshotBucket(
  id: GithubCopilotQuotaId,
  value: unknown,
  accountResetsAt: number | null,
  accountTbb: boolean | undefined,
  planScope: GithubCopilotPlanScope,
  isFreePlan: boolean,
): ParsedSnapshotBucket {
  if (!isRecord(value)) throw new Error('invalid GitHub Copilot quota snapshot');
  const explicitBucketTbb = typeof value.token_based_billing === 'boolean' ? value.token_based_billing : undefined;
  const bucketTbb = explicitBucketTbb ?? (accountTbb === true);
  const unit = resolveBucketUnit(id, bucketTbb, explicitBucketTbb, isFreePlan);
  const resetsAt = parseResetTimestamp(value.quota_reset_at) ?? accountResetsAt;

  if (value.unlimited === true) {
    if (id === 'premium_interactions') {
      const creditsUsedRaw = parseFiniteNumber(value.credits_used);
      const creditsUsed = creditsUsedRaw !== null && creditsUsedRaw >= 0 ? creditsUsedRaw : null;
      const percentRemaining = parseFiniteNumber(value.percent_remaining);
      const overagePermitted = value.overage_permitted === true;
      const depleted =
        value.has_quota === false
        && !overagePermitted
        && (percentRemaining === null || percentRemaining <= 0);
      if (planScope === 'organization' || creditsUsed !== null || depleted) {
        return {
          kind: 'pooled',
          pooledQuota: { unit, creditsUsed, depleted, resetsAt },
          bucketTbb,
        };
      }
    }
    return { kind: 'included' };
  }

  const entitlementRaw = parseFiniteNumber(value.entitlement);
  const entitlement = entitlementRaw !== null && entitlementRaw >= 0 ? entitlementRaw : null;
  // Skip buckets with no allocated personal entitlement (e.g. Free TBB
  // premium_interactions=0 or org seats without a personal numeric cap) instead
  // of fabricating 0% remaining.
  if (entitlement === 0) return { kind: 'skipped' };

  const remainingRaw = parseFiniteNumber(value.remaining) ?? parseFiniteNumber(value.quota_remaining);
  const remaining = remainingRaw !== null ? Math.max(0, remainingRaw) : null;
  const percentRemaining = parseFiniteNumber(value.percent_remaining);

  let usedPercent: number;
  if (percentRemaining !== null) {
    usedPercent = clampPercent(Math.round((100 - percentRemaining) * 100) / 100);
  } else if (entitlement !== null && entitlement > 0 && remainingRaw !== null) {
    usedPercent = clampPercent(Math.round((((entitlement - remainingRaw) / entitlement) * 100) * 100) / 100);
  } else {
    throw new Error('invalid GitHub Copilot quota meter');
  }

  const overageRaw = parseFiniteNumber(value.overage_count);
  return {
    kind: 'window',
    bucketTbb,
    window: {
      id,
      unit,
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
 * Enterprise, Pro / Pro+, and Free (`limited_user_quotas`) accounts, respecting
 * `token_based_billing` (AI Credits vs legacy requests) and organization shared pools.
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

  const planScope = resolvePlanScope(value);
  const rawPlan = typeof value.copilot_plan === 'string' ? value.copilot_plan.trim().toLowerCase() : '';
  const rawSku = typeof (value.access_type_sku ?? value.sku) === 'string'
    ? String(value.access_type_sku ?? value.sku).trim().toLowerCase()
    : '';
  const isFreePlan = rawSku.includes('free_limited') || rawPlan === 'free';
  const accountTbb = typeof value.token_based_billing === 'boolean' ? value.token_based_billing : undefined;
  let tokenBasedBilling = accountTbb === true;

  const accountResetsAt = parseResetTimestamp(
    value.quota_reset_date_utc,
    value.quota_reset_date,
    value.limited_user_reset_date_utc,
    value.limited_user_reset_date,
  );

  const windows: GithubCopilotUsageWindow[] = [];
  const included: GithubCopilotQuotaId[] = [];
  let pooledQuota: GithubCopilotPooledQuota | null = null;
  let usedLimitedFallback = false;

  if (hasSnapshots) {
    for (const id of GITHUB_COPILOT_QUOTA_IDS) {
      const bucket = snapshots[id];
      if (bucket == null) continue;
      const parsed = parseSnapshotBucket(id, bucket, accountResetsAt, accountTbb, planScope, isFreePlan);
      if (parsed.kind === 'included') {
        included.push(id);
      } else if (parsed.kind === 'pooled') {
        pooledQuota = parsed.pooledQuota;
        if (parsed.bucketTbb) tokenBasedBilling = true;
      } else if (parsed.kind === 'window') {
        windows.push(parsed.window);
        if (parsed.bucketTbb) tokenBasedBilling = true;
      }
    }
  }
  if (windows.length === 0 && included.length === 0 && pooledQuota === null && hasLimitedQuotas) {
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
        unit: 'requests',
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
    planScope,
    tokenBasedBilling,
    resetsAt: usedLimitedFallback ? (windows[0]?.resetsAt ?? accountResetsAt) : (pooledQuota?.resetsAt ?? accountResetsAt),
    windows,
    pooledQuota,
    included,
    fetchedAt,
  };
}
