import type {
  GhostProviderInfoBalance, GhostProviderInfoRequest, GhostProviderInfoSnapshot, GhostProviderInfoWindow,
} from '@cindy/plugin-protocol';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { scopedLabelAppliesToModel } from '@cindy/maker-shared/mixed-balance';
import { selectPluginWindowsForModel } from '@cindy/maker-shared/plugin-engine-quota';
import type { MenubarCodexBucketInput, MenubarSubscriptionInput, MenubarWindowInput } from '../menubar/snapshot.js';
import { SUBSCRIPTION_USAGE_TTL_MS } from '../subscription-accounts/usageView.js';

type ProviderInfoWindowInput = Omit<MenubarWindowInput, 'windowMinutes'> & { windowMinutes: number | null };
type ProviderInfoSource = Omit<MenubarSubscriptionInput, 'windows'> & { windows: ProviderInfoWindowInput[] };

export interface ProviderInfoReading {
  connected: boolean;
  topology: GhostProviderInfoSnapshot['topology'];
  accessKind: GhostProviderInfoSnapshot['accessKind'];
  billingMode: GhostProviderInfoSnapshot['billingMode'];
  resolvedModelId?: string;
  source?: ProviderInfoSource;
  plan?: string | null;
  balances?: readonly GhostProviderInfoBalance[];
  updatedAt?: number | null;
  unlimited?: boolean;
}

export function providerInfoTimestamp(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value < 10_000_000_000 ? value * 1000 : value : null;
}

const PLAN_NAMES: Readonly<Record<string, string>> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', 'pro lite': 'Pro Lite',
  max: 'Max', 'max 5x': 'Max 5×', 'max 20x': 'Max 20×',
  team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
  basic: 'Basic', student: 'Student', 'pro plus': 'Pro Plus', 'pro+': 'Pro Plus',
  personal: 'Personal', lite: 'Lite', standard: 'Standard', premium: 'Premium',
  'self serve business usage based': 'Self Serve Business Usage Based',
  'enterprise cbp usage based': 'Enterprise CBP Usage Based',
};

function planOf(source: ProviderInfoSource | undefined, plan: string | null | undefined): GhostProviderInfoSnapshot['plan'] {
  const keys = [source?.capacityPlan, source?.plan, plan].flatMap(value => {
    const key = value?.trim().toLowerCase().replace(/[_-]/g, ' ').replace('×', 'x');
    return key && Object.hasOwn(PLAN_NAMES, key) ? [key] : [];
  });
  const key = keys[0];
  if (!key) return null;
  const tier = key === 'max 5x' || key === 'max 20x' ? key.replace(' ', '_') : source?.family === 'claude' ? key.replace(/ /g, '_') : null;
  return { label: PLAN_NAMES[key], type: key.startsWith('max ') ? 'max' : key === 'pro lite' ? 'prolite' : key.replace(/ /g, '_'), tier };
}

const number = (value: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function selectWindows(
  source: ProviderInfoSource, windows: ProviderInfoWindowInput[], model: string | undefined, now: number,
): ProviderInfoWindowInput[] {
  if (!model) return windows;
  if (source.family === 'plugin' || source.family === 'shared' && windows.some(window => Array.isArray(window.models))) {
    const rows = windows.map(window => ({
      label: window.displayLabel ?? window.label ?? '',
      remainingPercent: 100 - window.usedPercent,
      windowMinutes: window.windowMinutes ?? undefined,
      resetsAt: providerInfoTimestamp(window.resetsAtMs) ?? undefined,
      models: window.models,
    }));
    const selected = new Set(selectPluginWindowsForModel(rows, { id: model }, now, { strictModelMatch: true }).windows);
    return windows.filter((_window, index) => selected.has(rows[index]));
  }
  return windows.filter(window => window.kind !== 'scoped' || scopedLabelAppliesToModel(window.label, { id: model }));
}

function projectWindows(
  source: ProviderInfoSource, bucket: MenubarCodexBucketInput | null,
  model: string | undefined, now: number, updatedAt: number | null,
): GhostProviderInfoWindow[] {
  const ordered = selectWindows(source, bucket?.windows ?? source.windows, model, now).map(window => ({
    ...window,
    windowMinutes: window.windowMinutes || (source.family === 'shared' ? 0
      : source.quotaFacts?.windowMinutes || (window.label === 'monthly' ? 30 * 1440 : 0)),
  })).filter(window =>
    Number.isFinite(window.usedPercent) && Number.isFinite(window.windowMinutes) && window.windowMinutes > 0
    && (window.expiresAtMs === undefined || (providerInfoTimestamp(window.expiresAtMs) ?? 0) > now)
  ).sort((a, b) => Number(a.kind === 'scoped') - Number(b.kind === 'scoped') || a.windowMinutes - b.windowMinutes);
  const counts = new Map<string, number>();
  return ordered.map(window => {
    const kind = window.kind === 'session' && window.windowMinutes === 300 ? 'five_hour'
      : window.kind === 'week' && window.windowMinutes === 10080 ? 'seven_day' : window.kind;
    const count = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, count);
    const usedPercent = Math.min(100, Math.max(0, window.usedPercent));
    const candidates = source.capacity?.filter(item => item.windowMinutes === window.windowMinutes);
    const otherCodexBucket = bucket?.windows !== undefined && source.windows.some(item => item.windowMinutes === window.windowMinutes);
    const capacity = candidates?.find(item => item.poolLabel != null && item.poolLabel === (window.displayLabel ?? window.label))
      ?? (!otherCodexBucket && window.kind !== 'scoped' && candidates?.length === 1 &&
        ordered.filter(item => item.kind !== 'scoped' && item.windowMinutes === window.windowMinutes).length === 1
        ? candidates[0] : undefined);
    return {
      id: count === 1 ? kind : `${kind}:${count}`, label: null,
      usedPercent, remainingPercent: 100 - usedPercent, windowMinutes: window.windowMinutes,
      resetsAt: providerInfoTimestamp(window.resetsAtMs), updatedAt,
      ...(window.kind === 'scoped' ? { scoped: true } : {}),
      ...(capacity ? { capacity: {
        status: capacity.status === 'ready' ? 'ready' : 'warming', fullUsd: number(capacity.fullUsd),
        remainingUsd: number(capacity.remainingUsd), observedDeltaPercent: number(capacity.observedDeltaPercent) ?? 0,
        requiredDeltaPercent: number(capacity.requiredDeltaPercent) ?? 0,
      } } : {}),
    };
  });
}

export function projectProviderInfo(
  query: GhostProviderInfoRequest, reading: ProviderInfoReading, at: string,
): GhostProviderInfoSnapshot {
  const { connected, topology, accessKind, billingMode, source } = reading;
  const now = Date.parse(at);
  const model = (reading.resolvedModelId ?? query.modelId)?.replace(/^chatgpt\//, '');
  const bucket = source?.family === 'codex' ? matchCodexBucketForModel(source.codexBuckets, model, now) : null;
  const updatedAt = providerInfoTimestamp(bucket?.windows !== undefined ? bucket.updatedAtMs : reading.updatedAt ?? source?.updatedAtMs);
  const windows = source ? projectWindows(source, bucket, model, now, updatedAt) : [];
  const expired = (value: number | null | undefined) => (providerInfoTimestamp(value) ?? Infinity) <= now;
  const factBalances = reading.balances ? [] : [
    ...(source?.quotaFacts?.balances ?? []),
    ...(source?.windows ?? []).flatMap(window => window.allowance ? [{
      currency: window.allowance.unit, remaining: window.allowance.remaining, total: window.allowance.total,
      resetsAt: window.resetsAtMs, expiresAt: window.expiresAtMs,
    }] : []),
  ];
  const liveFactBalances = factBalances.filter(balance => !expired(balance.resetsAt) && !expired(balance.expiresAt));
  const balances = (reading.balances ?? [
    ...liveFactBalances.map(balance => {
      const reset = providerInfoTimestamp(balance.resetsAt);
      const expiry = providerInfoTimestamp(balance.expiresAt);
      return { ...balance, resetsAt: reset === null || (expiry !== null && expiry < reset) ? expiry : reset };
    }),
    ...(source?.balances ?? []).map(item => ({ currency: item.currency, remaining: item.amount, total: null, resetsAt: null })),
    ...(source?.prepaidUsd != null ? [{ currency: 'USD', remaining: source.prepaidUsd, total: null, resetsAt: null }] : []),
    ...(source?.credits != null ? [{ currency: 'credits', remaining: source.credits, total: null, resetsAt: null }] : []),
  ]).flatMap(({ currency, remaining, total, resetsAt }) => /^(?:[A-Z]{3}|credits|tokens|premiumRequests|chatRequests|completions)$/i.test(currency)
    ? [{ currency, remaining: number(remaining), total: number(total), resetsAt: providerInfoTimestamp(resetsAt) }] : []);
  const hasQuota = billingMode === 'subscription' || billingMode === 'quota' || windows.length > 0 || balances.length > 0;
  const stale = updatedAt === null || now - updatedAt >= SUBSCRIPTION_USAGE_TTL_MS
    || [...windows, ...balances].some(item => item.resetsAt !== null && item.resetsAt <= now);
  const expiredUnlimited = source?.quotaFacts?.unlimited && expired(source.quotaFacts.unlimitedResetsAtMs);
  const unlimited = reading.unlimited || source?.creditsUnlimited || (source?.quotaFacts?.unlimited && !expiredUnlimited);
  const emptyStatus = expiredUnlimited || liveFactBalances.length < factBalances.length || source?.quotaReadStatus === 'stale'
    ? 'stale' : 'unavailable';
  const status = unlimited ? 'unlimited' : !windows.length && !balances.length ? emptyStatus : stale ? 'stale' : 'available';
  return {
    ok: true, at, providerId: query.providerId, connected, topology, accessKind, billingMode,
    plan: planOf(source, reading.plan),
    quota: hasQuota || status === 'unlimited' ? { status, updatedAt, windows, ...(balances.length ? { balances } : {}) } : null,
  };
}
