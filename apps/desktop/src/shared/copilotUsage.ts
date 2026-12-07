import { copilotModelsUrl, githubCopilotDomain, normalizeGitHubEnterpriseDomain, providerOAuthContract, providerPresetOAuth, type AgentKind, type OAuthProviderDescriptor, type Provider } from '@cindy/model-providers';

export const COPILOT_USAGE_ENDPOINT = 'https://api.github.com/copilot_internal/user';
export const COPILOT_USAGE_DASHBOARD = 'https://github.com/settings/copilot';

/** Account reads go to the API of the GitHub host the user signed in to. */
export function copilotUsageEndpoint(oauth: OAuthProviderDescriptor): string {
  const domain = githubCopilotDomain(oauth);
  return domain && domain !== 'github.com' ? `https://api.${domain}/copilot_internal/user` : COPILOT_USAGE_ENDPOINT;
}

/** The settings page on the same GitHub host as the usage endpoint. */
export function copilotUsageDashboard(endpoint: string): string | undefined {
  if (endpoint === COPILOT_USAGE_ENDPOINT) return COPILOT_USAGE_DASHBOARD;
  const host = /^https:\/\/api\.([^/]+)\/copilot_internal\/user$/.exec(endpoint)?.[1];
  const domain = host && normalizeGitHubEnterpriseDomain(host);
  return domain && domain === host ? `https://${domain}/settings/copilot` : undefined;
}

export interface CopilotUsageSnapshot {
  kind: 'copilot-quota';
  plan: string;
  unit: 'credits' | 'premiumRequests' | 'chatRequests' | 'completions' | null;
  state: 'personal' | 'shared' | 'unlimited' | 'unknown';
  hasQuota: boolean | null;
  used: number | null;
  remaining: number | null;
  percentRemaining: number | null;
  resetsAt: number | null;
  fetchedAt: number;
}

export function isCopilotUsageProvider(provider: Provider | null | undefined, agent?: AgentKind): boolean {
  const oauth = provider?.auth?.oauth;
  if (!provider || provider.source !== 'user' || provider.auth?.method !== 'oauth' || !oauth
    || providerOAuthContract(oauth) !== 'copilot' || oauth.clientId !== providerPresetOAuth('github-copilot')?.clientId) return false;
  return (agent ? [provider.routing[agent]] : Object.values(provider.routing)).some(route => {
    if (!route?.upstream || route.disabled) return false;
    const url = copilotModelsUrl(route.upstream);
    return !!url && !url.search && !url.hash;
  });
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function count(value: unknown): number | null {
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function date(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function parseCopilotUsage(value: unknown, fetchedAt: number): CopilotUsageSnapshot {
  const data = object(value);
  const plan = data.copilot_plan;
  if (typeof plan !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(plan)) throw new Error('Invalid Copilot usage response');
  const snapshots = object(data.quota_snapshots);
  const categories = ['premium_interactions', 'chat', 'completions'] as const;
  const available = categories.map(category => [category, object(snapshots[category])] as const)
    .filter(([, quota]) => quota.unlimited === true || (count(quota.entitlement) ?? 0) > 0);
  // A free tier can return an unallocated premium snapshot alongside a usable chat budget.
  const [category, quota] = available.find(([kind, entry]) => kind === 'premium_interactions' || entry.unlimited === false)
    ?? available[0] ?? [null, {}];
  const ownerType = object(data.billable_owner).account_type;
  const org = typeof ownerType === 'string' && /^(organization|enterprise)$/i.test(ownerType)
    || /(?:^|[_-])(business|enterprise)(?:$|[_-])/i.test(plan);
  const total = count(quota.entitlement);
  const remaining = count(quota.quota_remaining) ?? count(quota.remaining);
  const billing = typeof data.token_based_billing === 'boolean' ? data.token_based_billing : quota.token_based_billing;
  const unit = category === 'premium_interactions' ? billing === true ? 'credits'
    : billing === false ? 'premiumRequests' : null
    : category === 'chat' ? 'chatRequests' : category === 'completions' ? 'completions' : null;
  const personal = quota.unlimited === false && total !== null && total > 0;
  const personalRemaining = personal && remaining !== null && remaining <= total ? remaining : null;
  const hasQuota = typeof quota.has_quota === 'boolean' ? quota.has_quota : null;
  const shared = org && category === 'premium_interactions' && quota.unlimited === true && hasQuota !== null;
  const percentage = count(quota.percent_remaining);
  const resetSeconds = count(quota.quota_reset_at);
  return {
    kind: 'copilot-quota', plan, unit,
    state: personal ? 'personal' : shared ? 'shared' : quota.unlimited === true && !org ? 'unlimited' : 'unknown',
    hasQuota,
    // credits_used is not on the finite allowance denominator. Match the same basis as remaining.
    used: personal && personalRemaining !== null ? total - personalRemaining : null,
    remaining: personalRemaining,
    percentRemaining: personal && percentage !== null && percentage <= 100 ? percentage : null,
    resetsAt: resetSeconds !== null && resetSeconds > 0 && resetSeconds < 8.64e12 ? resetSeconds * 1000
      : date(quota.reset_date) ?? date(data.quota_reset_date_utc) ?? date(data.quota_reset_date),
    fetchedAt,
  };
}

export function currentCopilotUsage(snapshot: CopilotUsageSnapshot | null | undefined, now: number): CopilotUsageSnapshot | null {
  return snapshot && (snapshot.resetsAt === null || snapshot.resetsAt > now) ? snapshot : null;
}
