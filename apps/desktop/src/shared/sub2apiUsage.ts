export interface Sub2apiUsageQuota {
  limit: number;
  used: number;
  remaining: number;
}

export interface Sub2apiUsageSnapshot {
  kind: 'sub2api-usage';
  mode: 'quota_limited' | 'unrestricted';
  planName: string | null;
  remaining: number | null;
  unit: string;
  quota: Sub2apiUsageQuota | null;
  fetchedAt: number;
}

function invalidResponse(): never {
  throw new Error('invalid Sub2API usage response');
}

function optionalAmount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : invalidResponse();
}

function optionalText(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return invalidResponse();
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLength ? trimmed : invalidResponse();
}

export function sub2apiUsageEndpoint(upstream: string): string | null {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  url.pathname = `${basePath}/v1/usage`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function isSub2apiUsageRoute(route: {
  catalogPresetId?: string;
  upstream?: string;
  disabled?: boolean;
} | null | undefined): boolean {
  return route?.catalogPresetId === 'sub2api'
    && !route.disabled
    && !!route.upstream
    && sub2apiUsageEndpoint(route.upstream) !== null;
}

export function parseSub2apiUsage(value: unknown, fetchedAt: number): Sub2apiUsageSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidResponse();
  const payload = value as Record<string, unknown>;
  if (payload.mode !== 'quota_limited' && payload.mode !== 'unrestricted') return invalidResponse();
  if (payload.isValid !== undefined && typeof payload.isValid !== 'boolean') return invalidResponse();
  if (payload.isValid === false) return invalidResponse();

  let quota: Sub2apiUsageQuota | null = null;
  let quotaUnit: string | null = null;
  if (payload.quota !== undefined && payload.quota !== null) {
    if (typeof payload.quota !== 'object' || Array.isArray(payload.quota)) return invalidResponse();
    const rawQuota = payload.quota as Record<string, unknown>;
    const limit = optionalAmount(rawQuota.limit);
    const used = optionalAmount(rawQuota.used);
    if (limit === null || used === null) return invalidResponse();
    const remaining = optionalAmount(rawQuota.remaining) ?? Math.max(0, limit - used);
    quota = { limit, used, remaining };
    quotaUnit = optionalText(rawQuota.unit, 32);
  }

  const remaining = optionalAmount(payload.remaining)
    ?? optionalAmount(payload.balance)
    ?? quota?.remaining
    ?? null;
  const planName = optionalText(payload.planName, 128);
  const unit = optionalText(payload.unit, 32) ?? quotaUnit ?? 'USD';

  return {
    kind: 'sub2api-usage',
    mode: payload.mode,
    planName,
    remaining,
    unit,
    quota,
    fetchedAt,
  };
}
