import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '../contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';

import { useEffect, useState } from 'react';
import {
  legacyUsdMoney,
  normalizeRegionalMoney,
  type RegionalMoney,
} from '../../shared/regionalMoney';

export interface TodaySpendData {
  day: string;
  money: RegionalMoney | null;
  codexTokens: number | null;
}

function localDayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const todaySpendCache = createOwnerScopedLruCache<string, TodaySpendData>(4);

export function useTodaySpend(): TodaySpendData {
  const generation = useOptionalDataOwnerGeneration();
  const todayKey = localDayKey();
  const [data, setData] = useState<TodaySpendData>(() => (
    todaySpendCache.get(todayKey) ?? {
      day: todayKey,
      money: null,
      codexTokens: null,
    }
  ));

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    const initialDay = localDayKey();
    const cached = todaySpendCache.get(initialDay, owner);
    setData(cached ?? { day: initialDay, money: null, codexTokens: null });
    let cancelled = false;
    let currentDay = initialDay;
    const applyUpdate = (updater: (prev: TodaySpendData) => TodaySpendData) => {
      setData((prev) => {
        const next = updater(prev);
        if (isDataOwnerGenerationCurrent(owner)) {
          todaySpendCache.set(next.day, next, owner);
        }
        return next;
      });
    };

    const refreshClaude = (): void => {
      void window.electronAPI.maker.usage.getToday('claude-code').then((res) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        currentDay = res.day;
        const money =
          normalizeRegionalMoney(res.money) ??
          (typeof res.costUsd === 'number'
            ? legacyUsdMoney(res.costUsd)
            : null);
        applyUpdate((prev) => ({
          day: res.day,
          money: money ?? prev.money,
          codexTokens: prev.codexTokens,
        }));
      });
    };

    const refreshCodex = (): void => {
      void window.electronAPI.maker.usage.getToday('codex').then((res) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        applyUpdate((prev) => ({
          ...prev,
          codexTokens: res.totalTokens ?? prev.codexTokens,
        }));
      });
    };

    refreshClaude();
    refreshCodex();

    const unsubscribe = window.electronAPI.maker.usage.onTodaySpendChanged((res, stamp) => {
      if (cancelled || !isDataOwnerPushCurrent(stamp)) return;
      if (res.day === localDayKey()) {
        currentDay = res.day;
        const money =
          normalizeRegionalMoney(res.money) ??
          (typeof res.costUsd === 'number'
            ? legacyUsdMoney(res.costUsd)
            : null);
        applyUpdate((prev) => ({
          day: res.day,
          money,
          codexTokens: prev.codexTokens,
        }));
      }
    });

    const unsubscribeCodex = window.electronAPI.maker.usage.onTodayTokensChanged((snapshot, stamp) => {
      if (cancelled || !isDataOwnerPushCurrent(stamp)) return;
      applyUpdate((prev) => ({ ...prev, codexTokens: snapshot.total }));
    });

    const dateCheckInterval = setInterval(() => {
      const newDay = localDayKey();
      if (newDay !== currentDay) {
        currentDay = newDay;
        refreshClaude();
        refreshCodex();
      }
    }, 60_000);

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeCodex();
      clearInterval(dateCheckInterval);
    };
  }, [generation]);

  return data;
}
