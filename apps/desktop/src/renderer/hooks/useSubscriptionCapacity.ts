import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_MONTHLY_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  formatCapacityMoney,
  formatCapacityTokens,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import { parsePluginQuotaWindowLabel } from '@cindy/maker-shared/plugin-engine-quota';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import type { UsageCardAccount, UsageCardWindow } from '../components/status/usageCardModel';

const EMPTY_ESTIMATES: readonly SubscriptionCapacityEstimate[] = [];
const capacityCache = createOwnerScopedLruCache<string, readonly SubscriptionCapacityEstimate[]>(128);

export function useSubscriptionCapacity(options: {
  providerId: string | null | undefined;
  sessionId?: string | null;
  enabled: boolean;
}): readonly SubscriptionCapacityEstimate[] {
  const { providerId, sessionId, enabled } = options;
  const cacheKey = enabled && providerId ? JSON.stringify([providerId, sessionId ?? null]) : null;
  const ownerForCache = getDataOwnerGeneration();
  const [state, setState] = useState<{
    key: string | null;
    estimates: readonly SubscriptionCapacityEstimate[];
  }>(() => ({
    key: cacheKey,
    estimates: (cacheKey ? capacityCache.get(cacheKey, ownerForCache) : undefined) ?? EMPTY_ESTIMATES,
  }));

  useEffect(() => {
    const read = window.electronAPI?.maker?.usage?.getSubscriptionCapacity;
    if (!enabled || !providerId || !cacheKey || !read) {
      setState({ key: cacheKey, estimates: EMPTY_ESTIMATES });
      return;
    }
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    const fetchCapacity = () => {
      void read({ providerId, sessionId: sessionId ?? null })
        .then((rows) => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
          const next = Array.isArray(rows) ? rows : EMPTY_ESTIMATES;
          capacityCache.set(cacheKey, next, owner);
          setState({ key: cacheKey, estimates: next });
        })
        .catch(() => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
          const cached = capacityCache.get(cacheKey, owner);
          setState({ key: cacheKey, estimates: cached ?? EMPTY_ESTIMATES });
        });
    };
    fetchCapacity();
    const offTurnCost = window.electronAPI?.onUsageMessageTurnCost?.((_payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      capacityCache.delete(cacheKey, owner);
      fetchCapacity();
    });
    return () => {
      cancelled = true;
      offTurnCost?.();
    };
  }, [enabled, providerId, sessionId, cacheKey]);

  if (!enabled || !cacheKey) return EMPTY_ESTIMATES;
  if (state.key === cacheKey) return state.estimates;
  return capacityCache.get(cacheKey, ownerForCache) ?? EMPTY_ESTIMATES;
}

export function formatCapacityHoverNote(
  estimate: SubscriptionCapacityEstimate,
  liveRemainingPercent: number,
  locale: string | undefined,
  t: TFunction,
): string | undefined {
  if (estimate.status !== 'ready' || estimate.fullUsd === null || !(estimate.fullUsd > 0)) {
    return undefined;
  }
  const clampedRemaining = Math.min(100, Math.max(0, liveRemainingPercent));
  const full = formatCapacityMoney(estimate.fullUsd, locale);
  const remaining = formatCapacityMoney(estimate.fullUsd * (clampedRemaining / 100), locale);
  const tokens =
    estimate.fullTokens !== null && estimate.fullTokens > 0
      ? formatCapacityTokens(estimate.fullTokens)
      : null;
  if (tokens) {
    return t('quotaCard.capacityLine', { remaining, full, tokens });
  }
  return t('quotaCard.capacityLineNoTokens', { remaining, full });
}

function isWeeklyLikeWindow(window: UsageCardWindow): boolean {
  if (window.paceWindowMinutes === 10_080) return true;
  if (
    window.paceWindowMinutes !== undefined &&
    window.paceWindowMinutes >= 6 * 1440 &&
    window.paceWindowMinutes <= 8 * 1440
  ) {
    return true;
  }
  return window.key === 'seven-day' || window.key === 'weekly' || window.key === 'limit_7d';
}

function isMonthlyLikeWindow(window: UsageCardWindow): boolean {
  return (
    window.key === 'monthly' ||
    window.key.includes('month') ||
    (window.paceWindowMinutes !== undefined && window.paceWindowMinutes >= 28 * 1440)
  );
}

function isFiveHourLikeWindow(window: UsageCardWindow): boolean {
  if (window.paceWindowMinutes !== undefined && window.paceWindowMinutes <= 6 * 60) return true;
  return window.key === 'five-hour' || window.key === '5h' || window.key === 'limit_5h';
}

function isCompatibleFallbackWindow(
  window: UsageCardWindow,
  estimate: SubscriptionCapacityEstimate,
): boolean {
  if (estimate.poolKey === CAPACITY_FIVE_HOUR_POOL_KEY || estimate.windowMinutes <= 6 * 60) {
    return isFiveHourLikeWindow(window);
  }
  if (estimate.poolKey === CAPACITY_MONTHLY_POOL_KEY || estimate.windowMinutes >= 28 * 1440) {
    return isMonthlyLikeWindow(window);
  }
  if (estimate.poolKey === CAPACITY_WEEKLY_POOL_KEY || (estimate.windowMinutes >= 6 * 1440 && estimate.windowMinutes <= 8 * 1440)) {
    return isWeeklyLikeWindow(window);
  }
  if (window.paceWindowMinutes !== undefined && window.paceWindowMinutes > 0 && estimate.windowMinutes > 0) {
    const ratio = Math.max(window.paceWindowMinutes, estimate.windowMinutes) / Math.min(window.paceWindowMinutes, estimate.windowMinutes);
    return ratio <= 2;
  }
  return !isFiveHourLikeWindow(window);
}

function resolveWindowGroupPoolKey(
  title: string,
  knownPoolKeys: ReadonlySet<string>,
): string | null {
  const parsed = parsePluginQuotaWindowLabel(title);
  if (parsed.groupName) {
    const key = capacityGroupPoolKey(parsed.groupName);
    return knownPoolKeys.has(key) ? key : null;
  }
  const sep = title.lastIndexOf(' · ');
  if (sep > 0) {
    const prefix = title.slice(0, sep).trim();
    if (prefix) {
      const key = capacityGroupPoolKey(prefix);
      if (knownPoolKeys.has(key)) return key;
    }
  }
  return null;
}

export function attachCapacityNotesToCard(
  account: UsageCardAccount,
  estimates: readonly SubscriptionCapacityEstimate[],
  locale: string | undefined,
  t: TFunction,
): UsageCardAccount {
  const ready = estimates.filter((item) => item.status === 'ready' && item.fullUsd !== null);
  if (ready.length === 0 || account.windows.length === 0) return account;

  const knownPoolKeys = new Set(ready.map((item) => item.poolKey));
  let changed = false;
  const matchedPools = new Set<string>();
  const windows = account.windows.map((win) => {
    const groupPoolKey = resolveWindowGroupPoolKey(win.title, knownPoolKeys);
    let estimate: SubscriptionCapacityEstimate | undefined;

    if (win.capacityWindow !== undefined) {
      const target = win.capacityWindow;
      if (target) estimate = ready.find(item => item.poolKey === target.poolKey
        && item.windowMinutes === target.windowMinutes && !matchedPools.has(item.poolKey));
    } else if (groupPoolKey) {
      const candidate = ready.find((item) => item.poolKey === groupPoolKey);
      if (candidate && !matchedPools.has(candidate.poolKey)) {
        const sameGroupWindows = account.windows.filter(
          (other) => resolveWindowGroupPoolKey(other.title, knownPoolKeys) === groupPoolKey,
        );
        const hasGroupWeekly = sameGroupWindows.some(isWeeklyLikeWindow);
        if (hasGroupWeekly ? isWeeklyLikeWindow(win) : sameGroupWindows[sameGroupWindows.length - 1] === win) {
          estimate = candidate;
        }
      }
    } else if (isWeeklyLikeWindow(win)) {
      estimate = ready.find((item) => item.poolKey === CAPACITY_WEEKLY_POOL_KEY && !matchedPools.has(item.poolKey));
    } else if (isMonthlyLikeWindow(win)) {
      estimate = ready.find((item) => item.poolKey === CAPACITY_MONTHLY_POOL_KEY && !matchedPools.has(item.poolKey));
    } else if (isFiveHourLikeWindow(win)) {
      estimate = ready.find((item) => item.poolKey === CAPACITY_FIVE_HOUR_POOL_KEY && !matchedPools.has(item.poolKey));
    } else if (ready.length === 1 && !matchedPools.has(ready[0]!.poolKey) && isCompatibleFallbackWindow(win, ready[0]!)) {
      const hasDedicatedWeekly = account.windows.some(isWeeklyLikeWindow);
      const hasDedicatedMonthly = account.windows.some(isMonthlyLikeWindow);
      if (!hasDedicatedWeekly && !hasDedicatedMonthly && account.windows[account.windows.length - 1] === win) {
        estimate = ready[0];
      }
    }

    if (!estimate) return win;
    if (!Number.isFinite(win.window.utilization)) return win;
    matchedPools.add(estimate.poolKey);
    const liveRemaining = 100 - win.window.utilization;
    const note = formatCapacityHoverNote(estimate, liveRemaining, locale, t);
    if (!note) return win;
    changed = true;
    return { ...win, capacityNote: note };
  });

  return changed ? { ...account, windows } : account;
}
