import type { AgentKind, Provider, ProviderView } from '@cindy/model-providers';

export const CLOUDOS_ORIGINS = ['https://gemini-api.cloudos.com', 'https://gemini-api.beta.cloudos.com'] as const;

export interface CloudosUsageSnapshot {
  kind: 'cloudos-quota';
  usedPercent: number;
  resetsAt: number;
  fetchedAt: number;
}

export function cloudosUsageEndpoint(upstream: string): string | null {
  const url = URL.parse(upstream);
  if (!url || url.username || url.password || url.search || url.hash
    || !CLOUDOS_ORIGINS.some(origin => origin === url.origin)
    || !['/', '/v1', '/v1/'].includes(url.pathname)) return null;
  return url.origin + '/v1/usage';
}

export function isCloudosProvider(provider: Provider | ProviderView | null | undefined, agent?: AgentKind): boolean {
  if (!provider || provider.source !== 'user' || !['oauth', 'apiKey'].includes(provider.auth?.method)) return false;
  if ('connected' in provider && (!provider.connected || provider.suspended || provider.removed)) return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(route => {
    if (!route || route.disabled || !cloudosUsageEndpoint(route.upstream)) return false;
    if (provider.auth.method === 'apiKey') return true;
    const auth = provider.auth.oauth;
    const portal = new URL(route.upstream).origin.replace('gemini-api.', 'gemini.') + '/api/store/coding-auth/cindy';
    return auth?.flow === 'device-code' && auth.clientId === 'cloudos-cindy'
      && auth.deviceAuthorizationUrl === portal + '/device' && auth.tokenUrl === portal + '/token';
  });
}

export function parseCloudosUsage(value: unknown, fetchedAt: number): CloudosUsageSnapshot {
  const data = value as Record<string, unknown> | null;
  const used = data?.daily_used_pct;
  const resetsAt = typeof data?.resets_at === 'string' ? Date.parse(data.resets_at) : NaN;
  if (data?.plan !== 'coding_plan' || data.reset_window_hours !== 24
      || typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100
      || !Number.isFinite(resetsAt) || resetsAt <= fetchedAt) throw new Error('Invalid CloudOS quota');
  return { kind: 'cloudos-quota', usedPercent: used, resetsAt, fetchedAt };
}

export function currentCloudosUsage(snapshot: CloudosUsageSnapshot | null | undefined, now: number) {
  return snapshot && snapshot.resetsAt > now ? snapshot : null;
}
