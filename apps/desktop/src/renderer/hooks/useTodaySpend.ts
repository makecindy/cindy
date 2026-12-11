import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { isDataOwnerPushCurrent } from '../contexts/dataOwnerGeneration';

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

export function useTodaySpend(): TodaySpendData {
  const generation = useOptionalDataOwnerGeneration();
  const [data, setData] = useState<TodaySpendData>({
    day: localDayKey(),
    money: null,
    codexTokens: null,
  });

  useEffect(() => {
    setData({ day: localDayKey(), money: null, codexTokens: null });
    let cancelled = false;
    let currentDay = localDayKey();

    const refreshClaude = (): void => {
      void window.electronAPI.maker.usage.getToday('claude-code').then((res) => {
        if (cancelled) return;
        currentDay = res.day;
        const money =
          normalizeRegionalMoney(res.money) ??
          (typeof res.costUsd === 'number'
            ? legacyUsdMoney(res.costUsd)
            : null);
        setData((prev) => ({
          day: res.day,
          money: money ?? prev.money,
          codexTokens: prev.codexTokens,
        }));
      });
    };

    const refreshCodex = (): void => {
      void window.electronAPI.maker.usage.getToday('codex').then((res) => {
        if (cancelled) return;
        setData((prev) => ({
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
        setData((prev) => ({
          day: res.day,
          money,
          codexTokens: prev.codexTokens,
        }));
      }
    });

    const unsubscribeCodex = window.electronAPI.maker.usage.onTodayTokensChanged((snapshot, stamp) => {
      if (cancelled || !isDataOwnerPushCurrent(stamp)) return;
      setData((prev) => ({ ...prev, codexTokens: snapshot.total }));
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
