import { copilotModelsUrl, providerOAuthContract, providerPresetOAuth, type AgentKind, type Provider } from '@cindy/model-providers';

export const COPILOT_USAGE_ENDPOINT = 'https://api.github.com/copilot_internal/user';
export const COPILOT_USAGE_DASHBOARD = 'https://github.com/settings/copilot';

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
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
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
  const category = snapshots.premium_interactions ? 'premium_interactions' : snapshots.chat ? 'chat' : snapshots.completions ? 'completions' : null;
  const quota = object(category ? snapshots[category] : null);
  const ownerType = object(data.billable_owner).account_type;
  const org = typeof ownerType === 'string' && /^(organization|enterprise)$/i.test(ownerType)
    || /(?:^|[_-])(business|enterprise)(?:$|[_-])/i.test(plan);
  const total = count(quota.entitlement);
  const remaining = count(quota.remaining);
  const unit = category === 'premium_interactions' ? data.token_based_billing === true ? 'credits'
    : data.token_based_billing === false ? 'premiumRequests' : null
    : category === 'chat' ? 'chatRequests' : category === 'completions' ? 'completions' : null;
  const personal = quota.unlimited === false && total !== null && total > 0 && remaining !== null && remaining <= total;
  const percentage = count(quota.percent_remaining);
  return {
    kind: 'copilot-quota', plan, unit,
    state: personal ? 'personal' : org ? 'shared' : quota.unlimited === true ? 'unlimited' : 'unknown',
    hasQuota: typeof quota.has_quota === 'boolean' ? quota.has_quota : null,
    used: personal ? total - remaining : null,
    remaining: personal ? remaining : null,
    percentRemaining: personal && percentage !== null && percentage <= 100 ? percentage : null,
    resetsAt: date(quota.reset_date) ?? date(data.quota_reset_date),
    fetchedAt,
  };
}

export function currentCopilotUsage(snapshot: CopilotUsageSnapshot | null | undefined, now: number): CopilotUsageSnapshot | null {
  return snapshot && (snapshot.resetsAt === null || snapshot.resetsAt > now) ? snapshot : null;
}
