import type { AgentKind, Provider, ProviderView } from '@cindy/model-providers';

export const STEP_FUN_ORIGIN = 'https://api.stepfun.com';
export const STEP_FUN_PLAN_USAGE_ENDPOINT = `${STEP_FUN_ORIGIN}/step_plan/v1/usage`;

export interface StepFunPlanUsageSnapshot {
  kind: 'stepfun-plan-quota';
  buckets: Array<{
    total: string;
    remaining: string;
    usedPercent: number;
    resetsAt: number | null;
    expiresAt: number;
  }>;
  fetchedAt: number;
}

export function stepFunPlanUsageEndpoint(upstream: string): string | null {
  const url = URL.parse(upstream);
  if (!url || url.origin !== STEP_FUN_ORIGIN || url.username || url.password || url.search || url.hash) return null;
  return ['/step_plan', '/step_plan/v1'].includes(url.pathname.replace(/\/+$/, ''))
    ? STEP_FUN_PLAN_USAGE_ENDPOINT : null;
}

export function hasStepFunPlanRoute(provider: Provider | ProviderView | undefined | null, agent?: AgentKind): boolean {
  if (provider?.auth?.method !== 'apiKey') return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(route => route && !route.disabled && stepFunPlanUsageEndpoint(route.upstream) !== null);
}

export function isStepFunPlanProvider(provider: Provider | ProviderView | undefined | null, agent?: AgentKind): boolean {
  if (provider && 'connected' in provider && (!provider.connected || provider.suspended || provider.removed)) return false;
  return hasStepFunPlanRoute(provider, agent);
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const timestamp = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 8.64e15;
const credit = (v: unknown): v is string => typeof v === 'string' && /^\d{1,64}$/.test(v);

export function parseStepFunPlanUsage(value: unknown, fetchedAt: number): StepFunPlanUsageSnapshot {
  const invalid = () => new Error('invalid StepFun Step Plan usage response');
  if (!object(value) || value.schema_version !== 1 || value.scope !== 'personal_account'
      || !object(value.quota) || !Array.isArray(value.quota.credit_buckets)) throw invalid();
  const buckets: StepFunPlanUsageSnapshot['buckets'] = [];
  if (value.quota.state !== 'known') return { kind: 'stepfun-plan-quota', buckets, fetchedAt };
  for (const bucket of value.quota.credit_buckets) {
    if (!object(bucket)) throw invalid();
    if (bucket.type !== 'subscription') continue;
    if (!credit(bucket.total) || !credit(bucket.remaining) || BigInt(bucket.total) === 0n
        || BigInt(bucket.remaining) > BigInt(bucket.total)
        || typeof bucket.used_percent !== 'number' || !Number.isFinite(bucket.used_percent)
        || bucket.used_percent < 0 || bucket.used_percent > 100 || !timestamp(bucket.expires_at_ms)
        || (bucket.resets_at_ms != null && !timestamp(bucket.resets_at_ms))) throw invalid();
    buckets.push({ total: bucket.total, remaining: bucket.remaining, usedPercent: bucket.used_percent,
      resetsAt: timestamp(bucket.resets_at_ms) ? bucket.resets_at_ms : null, expiresAt: bucket.expires_at_ms });
  }
  return { kind: 'stepfun-plan-quota', buckets, fetchedAt };
}

export function currentStepFunPlanBuckets(snapshot: StepFunPlanUsageSnapshot | null | undefined, now: number) {
  return snapshot?.buckets.filter(bucket => bucket.expiresAt > now && (bucket.resetsAt === null || bucket.resetsAt > now)) ?? [];
}
