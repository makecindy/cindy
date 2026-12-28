import { GENERIC_BUCKET_KEYS } from '@cindy/maker-shared/codex-usage-buckets';
import { providerQuotaBalance, publicQuotaAccountId, type ProviderAccountQuotaResult } from '../../shared/providerAccountQuota.js';
import { ADAPTIVE_QUOTA_TIERS } from '../usage/adaptiveQuotaRefresh.js';
import { SUBSCRIPTION_USAGE_TTL_MS } from '../subscription-accounts/usageView.js';
import { isLiveQuotaWindow, type MenubarSourceInput, type MenubarSubscriptionInput, type MenubarWindowInput } from '../menubar/snapshot.js';

function quotaObservationTimes(source: MenubarSubscriptionInput, liveWindows: readonly MenubarWindowInput[]) {
  const accountAt = source.quotaObservedAtMs === undefined ? source.updatedAtMs : source.quotaObservedAtMs;
  const times = liveWindows.map(window => window.observedAtMs === undefined ? accountAt : window.observedAtMs);
  if (!times.length || source.credits !== null || source.creditsUnlimited) times.push(accountAt);
  return times;
}

export function projectProviderAccountUsage(
  sources: readonly MenubarSourceInput[], providerId: string | undefined, nowMs: number, stale = false,
  staleProviderIds: readonly string[] = [],
): ProviderAccountQuotaResult {
  const accounts: ProviderAccountQuotaResult['accounts'] = [];
  for (const source of sources) {
    if (source.kind !== 'subscription' || source.device || source.shared
      || (providerId !== undefined && source.providerId !== providerId)) continue;
    const scopedWindows = source.family === 'codex' ? Object.entries(source.codexBuckets ?? {}).flatMap(([key, bucket]) => {
      if (GENERIC_BUCKET_KEYS.has(key) || !bucket.windows) return [];
      const displayLabel = (bucket.limitName?.trim() || key).slice(0, 256);
      return bucket.windows.map(window => ({ ...window, displayLabel }));
    }) : [];
    const allWindows = source.windowsTruncated ? [] : source.windows.concat(scopedWindows);
    const liveWindows = allWindows.filter(window => isLiveQuotaWindow(window, nowMs));
    const windows = liveWindows.map(window => ({
      kind: window.kind,
      label: window.displayLabel ?? window.label ?? null,
      ...(window.models !== undefined ? { models: [...window.models] } : {}),
      usedPercent: Math.max(0, Math.min(100, window.usedPercent)),
      windowMinutes: window.windowMinutes > 0 ? window.windowMinutes : null,
      resetsAtMs: window.resetsAtMs,
      ...(window.expiresAtMs !== undefined ? { expiresAtMs: window.expiresAtMs } : {}),
      ...(window.allowance ? { allowance: {
        remaining: window.allowance.remaining, total: window.allowance.total, unit: window.allowance.unit,
      } } : {}),
    }));
    const balances = (source.balances ?? []).filter(row => /^[A-Z]{3}$/.test(row.currency) && Number.isFinite(row.amount))
      .map(({ currency, amount }) => ({ currency, amount }));
    const quotaBalances = (source.quotaFacts?.balances ?? []).flatMap(({ currency, remaining, total, resetsAt, expiresAt }) => {
      const balance = providerQuotaBalance.safeParse({
        unit: currency, remaining, total, resetsAtMs: resetsAt, ...(expiresAt !== undefined ? { expiresAtMs: expiresAt } : {}),
      });
      return balance.success ? [balance.data] : [];
    });
    const liveBalances = quotaBalances.filter(balance => (balance.resetsAtMs === null || balance.resetsAtMs > nowMs)
      && (balance.expiresAtMs === undefined || balance.expiresAtMs > nowMs));
    if (source.family === 'stepfun-plan') {
      for (const { allowance, resetsAtMs, expiresAtMs } of windows) {
        if (allowance) liveBalances.push({ ...allowance, resetsAtMs, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) });
      }
    }
    const unlimitedReset = source.quotaFacts?.unlimitedResetsAtMs ?? null;
    const unlimitedExpired = source.quotaFacts?.unlimited === true && unlimitedReset !== null && unlimitedReset <= nowMs;
    const unlimited = source.quotaFacts?.unlimited === true && !unlimitedExpired;
    const measured = windows.length > 0 || balances.length > 0 || liveBalances.length > 0 || unlimited
      || source.credits !== null || source.creditsUnlimited || source.prepaidUsd !== null;
    const maxAgeMs = source.family === 'claude' || source.family === 'codex' ? SUBSCRIPTION_USAGE_TTL_MS
      : source.family === 'grok' ? ADAPTIVE_QUOTA_TIERS.xaiSubscription.idleThrottleMs
      : source.family === 'plugin' ? ADAPTIVE_QUOTA_TIERS.pluginHarness.idleThrottleMs
      : ADAPTIVE_QUOTA_TIERS.officialProviderApi.idleThrottleMs;
    const times = quotaObservationTimes(source, liveWindows);
    const observed = times.filter((at): at is number => at !== null && Number.isSafeInteger(at) && at > 0);
    const updatedAtMs = source.family === 'claude' && observed.length < times.length ? null
      : observed.reduce<number | null>((latest, at) => Math.max(latest ?? 0, at), null);
    const oldReading = liveWindows.some(window => window.observationUnconfirmed)
      || observed.some(at => nowMs - at >= maxAgeMs)
      || (source.pooled && source.quotaObservedAtMs !== undefined && observed.length < times.length);
    let status: ProviderAccountQuotaResult['accounts'][number]['status'] = 'unavailable';
    if (source.quotaReadStatus === 'stale' || (measured && (stale || oldReading))
      || (!measured && (windows.length < allWindows.length || liveBalances.length < quotaBalances.length || unlimitedExpired))) status = 'stale';
    else if (unlimited || (source.creditsUnlimited && !windows.length)) status = 'unlimited';
    else if (measured) status = 'available';
    const accountId = publicQuotaAccountId(source.localPoolAccountId);
    accounts.push({
      ...(accountId ? { accountId } : {}),
      providerId: source.providerId, status, updatedAtMs, windows, balances,
      ...(liveBalances.length ? { quotaBalances: liveBalances } : {}),
      ...(unlimited ? { unlimitedResetsAtMs: unlimitedReset } : {}),
      credits: source.credits, creditsUnlimited: source.creditsUnlimited || (source.credits !== null ? false : null),
      prepaidUsd: source.prepaidUsd,
    });
  }
  const staleProvider = providerId ? staleProviderIds.includes(providerId) : staleProviderIds.length > 0;
  const status = accounts.some(row => row.status === 'available' || row.status === 'unlimited') ? 'available'
    : staleProvider || accounts.some(row => row.status === 'stale') ? 'stale' : 'unavailable';
  return { status, accounts };
}
