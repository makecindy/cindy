/**
 * Local subscription capacity hook and popover card annotation helpers.
 *
 * Queries `maker:usage:subscription-capacity` only when the hover card is open for a local
 * single-account subscription, avoiding background IPC chatter while idle.
 */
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
import type { MoneyCurrency } from '../../shared/regionalMoney';
import type { UsageCardAccount, UsageCardWindow } from '../components/status/usageCardModel';

export function useSubscriptionCapacity(options: {
  providerId: string | null | undefined;
  sessionId?: string | null;
  enabled: boolean;
}): readonly SubscriptionCapacityEstimate[] {
  const { providerId, sessionId, enabled } = options;
  const [estimates, setEstimates] = useState<readonly SubscriptionCapacityEstimate[]>([]);

  useEffect(() => {
    const read = window.electronAPI?.maker?.usage?.getSubscriptionCapacity;
    if (!enabled || !providerId || !read) {
      setEstimates([]);
      return;
    }
    let cancelled = false;
    void read({ providerId, sessionId: sessionId ?? null })
      .then((rows) => {
        if (!cancelled) setEstimates(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!cancelled) setEstimates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, providerId, sessionId]);

  return estimates;
}

/**
 * Formats one quiet secondary line under a hover-card window.
 * Strictly returns `undefined` unless the estimate is `ready`, keeping warming accounts quiet.
 */
export function formatCapacityHoverNote(
  estimate: SubscriptionCapacityEstimate,
  liveRemainingPercent: number,
  currency: MoneyCurrency,
  locale: string | undefined,
  t: TFunction,
): string | undefined {
  if (estimate.status !== 'ready' || estimate.fullUsd === null || !(estimate.fullUsd > 0)) {
    return undefined;
  }
  const clampedRemaining = Math.min(100, Math.max(0, liveRemainingPercent));
  const full = formatCapacityMoney(estimate.fullUsd, currency, locale);
  const remaining = formatCapacityMoney(estimate.fullUsd * (clampedRemaining / 100), currency, locale);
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
  // `pluginEngineUsageAccount` localizes the period suffix (`Gemini Models · 周限`),
  // so fall back to the prefix before ` · ` when it maps to an existing pool estimate.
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

/**
 * Annotates matching windows on a single-account `UsageCardAccount` with ready-only capacity notes.
 * Returns the original object untouched when no ready estimates match.
 */
export function attachCapacityNotesToCard(
  account: UsageCardAccount,
  estimates: readonly SubscriptionCapacityEstimate[],
  currency: MoneyCurrency,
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
      // Multi-pool plugin engine card: attach only to that group's weekly (or longest) window.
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
    const note = formatCapacityHoverNote(estimate, liveRemaining, currency, locale, t);
    if (!note) return win;
    changed = true;
    return { ...win, capacityNote: note };
  });

  return changed ? { ...account, windows } : account;
}
